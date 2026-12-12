import { randomUUID } from "node:crypto";

import { sameModelSelection } from "../shared/model-selection.ts";
import type { ModelSelection } from "./contracts.ts";
import { alias, sameLogin, successors, type Chain, type Login, type Rotation } from "./limit-rotation.ts";
import { LimitWaitStore, type LimitWait, type UsageWaitView } from "./limit-wait-store.ts";
import { wakeClock } from "./pc-wake.ts";
import type { RateLimitsReport } from "./rate-limits-store.ts";
import { TASK_RESUME_PROMPT } from "./turn-context.ts";

const MINUTE = 60_000;
const PROBES = [5, 15, 30, 60, 120, 240];
const MARGIN = 30_000;
type Current = { threadId: string; controlKey: string; requestKey?: string; busy: boolean };
type Tracked = { botId: string; threadId: string; selection: ModelSelection; controlKey: string; ownerDeviceId: string; origin: LimitWait["origin"]; waitId?: string; loginKey?: string; generation?: number; effectiveModel?: string; modelCap?: boolean; turnId?: string; failure?: Pick<LimitWait, "resetsAt" | "messageId" | "requiredWindows" | "loginKey"> };
type Handoff = { selection: ModelSelection; loginKey: string; controlKey: string; activate(): void };
type Deps = {
  file?: string; store?: LimitWaitStore; now?(): number; deviceId(): string;
  current(botId: string, instanceId?: string): Current | null;
  canRead?(selection: ModelSelection): boolean;
  /** undefined for engines without a binding, null for an unverified login. */
  loginKey?(instanceId: string): string | null | undefined;
  rotation?: Rotation;
  handoff?(row: LimitWait, accept?: (id: string) => boolean): Handoff | undefined;
  usage(row: LimitWait, binding?: { identity: string; valid(): boolean }): Promise<{ report?: RateLimitsReport; error?: string; retryAt: number; stored?: RateLimitsReport }>;
  dispatch(row: LimitWait, prompt: string): Promise<void>;
  changed?(row: LimitWait, view: UsageWaitView): void;
  released?(row: LimitWait): void;
};

export class LimitWaits {
  readonly store: LimitWaitStore;
  private readonly deps: Deps;
  private readonly now: () => number;
  private readonly wake = wakeClock(10_000);
  private readonly turns = new Map<string, Tracked>();
  private readonly restoring = new Set<string>();
  private readonly faulted = new Map<string, string>();
  private readonly lastDispatch = new Map<string, number>();
  private readonly chains = new Map<string, Chain>();
  private pulse?: Promise<void>;

  constructor(deps: Deps) {
    this.deps = deps;
    this.store = deps.store ?? new LimitWaitStore(deps.file);
    this.now = deps.now ?? Date.now;
  }

  track(botId: string, threadId: string, selection: ModelSelection, waitId?: string, origin: LimitWait["origin"] = {}, binding?: Pick<Tracked, "loginKey" | "generation" | "effectiveModel">): void {
    const current = this.deps.current(botId, selection.instanceId);
    if (current?.threadId === threadId) this.turns.set(threadId, { botId, threadId, selection: { ...selection }, controlKey: current.controlKey, ownerDeviceId: this.deps.deviceId(), waitId, origin, ...binding });
  }

  bind(threadId: string, turnId?: string): void {
    const turn = this.turns.get(threadId);
    if (turn) turn.turnId = turnId;
  }

  continuation(id?: string) {
    return id ? this.chains.get(id)?.destination : undefined;
  }

  started(id: string, selection: ModelSelection) {
    const destination = this.continuation(id);
    const row = this.store.get(id);
    if (row && destination && !destination.started && sameModelSelection(destination.selection, selection) && this.deps.rotation) {
      destination.started = this.deps.rotation.label(destination.slot);
      this.deps.changed?.(row, this.view(row));
    }
  }

  messageId(threadId: string): string | undefined {
    const id = this.turns.get(threadId)?.waitId;
    return id ? this.store.get(id)?.messageId : undefined;
  }

  failed(threadId: string, turnId: string | undefined, limit: { resetsAt: number | null; model?: boolean }, messageId: string, requiredWindows: string[], loginKey?: string, effectiveModel?: string): void {
    const turn = this.turns.get(threadId);
    // A model cap leaves the account windows with room, so with no reset of its own nothing can tell when it lifts.
    if (turn && turn.turnId === turnId && (!limit.model || limit.resetsAt !== null)) {
      turn.modelCap = limit.model;
      if (effectiveModel) turn.effectiveModel = effectiveModel;
      turn.failure = { resetsAt: limit.resetsAt, messageId, requiredWindows, loginKey: loginKey ?? turn.loginKey };
    }
  }

  settled(threadId: string, turnId: string | undefined, ok: boolean, interrupted = false): void {
    const turn = this.turns.get(threadId);
    if (!turn || turn.turnId !== turnId) return;
    this.turns.delete(threadId);
    const previous = turn.waitId ? this.store.get(turn.waitId) : undefined;
    if (previous && previous.state !== "dispatching") return;
    if (!turn.failure || ok || interrupted) {
      if (previous) this.save({ ...previous, state: "manual" }, ok);
      return;
    }
    const current = this.deps.current(turn.botId, turn.selection.instanceId);
    if (current?.threadId !== threadId || current.controlKey !== turn.controlKey || turn.ownerDeviceId !== this.deps.deviceId() || (turn.waitId && !previous)) return;
    const now = this.now();
    const reset = turn.failure.resetsAt;
    const row: LimitWait = { botId: turn.botId, threadId, selection: turn.selection, controlKey: turn.controlKey,
      requestKey: current.requestKey, generation: turn.generation, effectiveModel: turn.effectiveModel,
      ownerDeviceId: turn.ownerDeviceId, origin: turn.origin, ...turn.failure, turnId: turnId ?? "", id: previous?.id ?? randomUUID(),
      createdAt: previous?.createdAt ?? now, expiresAt: previous?.expiresAt ?? now + 8 * 24 * 60 * MINUTE,
      attempts: previous?.attempts ?? 0, probe: previous?.probe ?? 0, weekly: reset !== null && reset - now > 5 * 60 * MINUTE,
      state: (previous?.attempts ?? 0) >= 3 ? "manual" : "waiting",
      nextCheckAt: reset === null ? now + PROBES[0]! * MINUTE : reset + MARGIN,
    };
    const chain = this.chains.get(row.id);
    if (previous && previous.loginKey === row.loginKey) row.requiredWindows = [...new Set([...previous.requiredWindows, ...row.requiredWindows])];
    if (this.deps.rotation && (!previous || chain)) {
      if (!this.sameLogin(row) || (previous && previous.loginKey !== row.loginKey)) {
        this.save({ ...row, state: "manual" });
        return;
      }
      const live: Chain = chain ?? { slots: this.deps.rotation.snapshot(), attempted: new Set<string>(), handedOff: false };
      live.destination = undefined;
      const claim: LimitWait = { ...row, state: "dispatching" };
      this.chains.set(row.id, live);
      if (!this.save(claim)) return;
      // Settlement is synchronous. Release the failed process before doing any candidate work.
      queueMicrotask(() => void this.advance(claim, live, Boolean(turn.modelCap), !previous).catch(() => this.dispatchFailed(row.id)));
      return;
    }
    const target = !previous && turn.selection.mode === "automatic" && this.deps.handoff?.(row);
    if (!target) {
      // Another cap cannot silently drop a previously observed window or
      // rebind an in-flight continuation to a new login.
      const verified = (!previous || previous.loginKey === row.loginKey) && this.sameLogin(row);
      this.save(verified ? row : { ...row, state: "manual" });
      return;
    }
    // Claim before changing the bot. A crash anywhere after this write is
    // recovered as manual, just like a continuation after a reset.
    const claimed: LimitWait = { ...row, selection: target.selection, controlKey: target.controlKey,
      loginKey: target.loginKey, requiredWindows: [], state: "dispatching", attempts: 1 };
    if (!this.save(claimed)) return;
    try { target.activate(); }
    catch { this.dispatchFailed(row.id); return; }
    // Let the completing turn release its live process and busy flag.
    queueMicrotask(() => {
      if (this.deps.current(row.botId)?.busy) this.dispatchFailed(row.id);
      else void this.dispatch(claimed);
    });
  }

  private conflicts(slot: Login, id: string, includeWaiting = false) {
    const rotation = this.deps.rotation!;
    return this.store.all().some(other => {
      if (other.id === id || other.state === "manual" || this.faulted.has(other.id)) return false;
      const login = rotation.login(other.selection.instanceId);
      return login && ((includeWaiting && alias(login) === alias(slot)) || (other.state === "dispatching" && (login.base === slot.base || alias(login) === alias(slot))));
    });
  }

  private async advance(row: LimitWait, chain: Chain, modelCap: boolean, first: boolean) {
    const rotation = this.deps.rotation!;
    const id = row.id;
    const source = chain.slots.find(slot => slot.id === row.selection.instanceId);
    if (!source) return this.dispatchFailed(id);
    const active = () => this.store.get(id) === row && !this.faulted.has(id) && this.valid(row) && !this.conflicts(source, id)
      && !this.deps.current(row.botId)?.busy && rotation.current(row) && this.sameLogin(row);
    const stop = () => { if (this.store.get(id) === row) this.dispatchFailed(id); };
    if (!active() || !sameLogin(source, rotation.login(source.id))) return stop();
    chain.attempted.add(alias(source));
    const deadline = this.now() + 30_000;
    const unchanged = (slot: Login) => sameLogin(slot, rotation.login(slot.id)) && rotation.allowed(slot);
    const ready = (slot: Login) => unchanged(slot) && !this.conflicts(slot, id, true) && rotation.eligible(slot, row);
    const guard = (slot: Login) => active() && unchanged(source) && ready(slot) && this.now() < deadline;
    let slot: Login | undefined;
    let capacityStillAvailable = () => true;
    if (!modelCap) for (const candidate of successors(chain.slots, source, chain.attempted)) {
      if (!active() || this.now() >= deadline) return stop();
      if (!rotation.allowed(candidate)) continue;
      if (!sameLogin(candidate, rotation.login(candidate.id))) return stop();
      if (!ready(candidate)) continue;
      chain.attempted.add(alias(candidate));
      if (!await rotation.verify(candidate) || !guard(candidate)) return stop();
      const selection = { ...row.selection, instanceId: candidate.id };
      const since = this.now();
      const result = await this.deps.usage({ ...row, selection, loginKey: candidate.loginKey, generation: candidate.generation },
        { identity: candidate.identity, valid: () => guard(candidate) });
      if (!guard(candidate)) return stop();
      if (!hasCapacity(result, selection.model, since, this.now(), candidate.engine)) continue;
      capacityStillAvailable = () => hasCapacity({ ...result, stored: rotation.stored?.(candidate.id) ?? result.stored },
        selection.model, since, this.now(), candidate.engine);
      slot = candidate;
      break;
    }
    if (!active() || this.now() >= deadline) return stop();
    // CLI credentials can change without a settings mutation while the scan is running.
    if (!await rotation.verify(source) || !active() || this.now() >= deadline) return stop();
    const handoff = !slot && (!modelCap || first) && !chain.handedOff && source.engine === "claude" && row.selection.mode === "automatic"
      ? this.deps.handoff?.(row, id => {
        const candidate = chain.slots.find(item => item.id === id);
        return Boolean(candidate && ready(candidate));
      }) : undefined;
    if (handoff) {
      chain.handedOff = true;
      slot = chain.slots.find(item => item.id === handoff.selection.instanceId);
      if (!slot || slot.loginKey !== handoff.loginKey || !guard(slot)) return stop();
    }
    if (!slot) { this.save({ ...row, state: "waiting" }); return; }
    const target = slot;
    if (!handoff && (!await rotation.verify(target) || !guard(target))) return stop();
    const selection = handoff?.selection ?? { ...row.selection, instanceId: target.id };
    const to: LimitWait = { ...row, selection, loginKey: target.loginKey, generation: target.generation,
      controlKey: handoff?.controlKey ?? rotation.control(row, target), effectiveModel: handoff ? undefined : row.effectiveModel,
      requiredWindows: [], probe: 0, resetsAt: null, weekly: false, nextCheckAt: 0 };
    chain.attempted.add(alias(target));
    if (handoff) {
      // The bot patch broadcasts synchronously. Persist its exact destination first.
      if (!guard(target)) return stop();
      const priorControlKey = this.deps.current(row.botId, target.id)?.controlKey;
      if (!priorControlKey) return stop();
      if (!this.save({ ...to, requestKey: undefined, priorControlKey })) return;
      if (!unchanged(target) || !unchanged(source) || this.chains.get(id) !== chain) return this.dispatchFailed(id);
      handoff.activate();
    } else {
      chain.transition = { from: row, controlKey: rotation.control(row, target, true) };
      await rotation.commit(target.id, () => guard(target) && capacityStillAvailable());
    }
    chain.transition = undefined;
    const current = this.deps.current(row.botId, target.id);
    if (this.store.get(id)?.state !== "dispatching" || this.chains.get(id) !== chain) return;
    if (!current || current.busy) return this.dispatchFailed(id);
    const claimed = { ...to, requestKey: current.requestKey };
    if (!this.valid(claimed) || !rotation.current(claimed) || !unchanged(target) || !unchanged(source)) return this.dispatchFailed(id);
    if (!this.save(claimed)) return;
    chain.destination = { slot: target, selection, sameEngine: !handoff };
    this.reconcile();
    await this.dispatch(claimed);
  }

  held(botId: string): boolean { return this.store.all().some((row) => row.botId === botId && !this.faulted.has(row.id) && (row.state === "waiting" || row.state === "dispatching")); }

  view(row: LimitWait): UsageWaitView {
    const account = this.continuation(row.id)?.started;
    return { id: row.id, ownerDeviceId: row.ownerDeviceId, state: this.faulted.has(row.id) ? "manual" : row.state,
      weekly: row.weekly, resumesAt: row.resetsAt === null ? null : row.nextCheckAt,
      ...(account ? { account } : this.chains.has(row.id) ? { scanning: true } : {}),
    };
  }

  cancel(botId: string, waitId?: string, preserveTurn = false): void {
    if (waitId && !this.store.all().some((row) => row.id === waitId && row.botId === botId && row.ownerDeviceId === this.deps.deviceId())) return;
    for (const [id, bot] of this.faulted) if (bot === botId && (!waitId || id === waitId)) this.faulted.delete(id);
    for (const [thread, turn] of this.turns) if (turn.botId === botId) {
      const current = preserveTurn ? this.deps.current(botId, turn.selection.instanceId) : null;
      if (current?.threadId === thread) { turn.controlKey = current.controlKey; turn.waitId = undefined; }
      else this.turns.delete(thread);
    }
    for (const row of this.store.all()) if (row.botId === botId && (!waitId || row.id === waitId) && row.ownerDeviceId === this.deps.deviceId()) {
      if (!this.save({ ...row, state: "manual" }, true)) throw new Error("Usage wait cancellation could not be saved");
    }
  }

  reconcile(): void {
    for (const row of this.store.all()) {
      if (row.ownerDeviceId !== this.deps.deviceId() || this.restoring.has(row.id)) continue;
      if (!this.reconcileControl(row)) continue;
      if (row.state === "waiting" && this.deps.canRead?.(row.selection) === false) this.save({ ...row, state: "manual" });
      else this.deps.changed?.(row, this.view(row));
    }
  }

  invalidateAccount(instanceId: string): void {
    for (const row of this.store.all()) {
      if (row.selection.instanceId !== instanceId || this.restoring.has(row.id) || row.ownerDeviceId !== this.deps.deviceId()) continue;
      if (!this.deps.rotation) this.cancel(row.botId, row.id);
      else {
        const current = this.deps.current(row.botId, instanceId);
        if (current?.threadId === row.threadId) this.save({ ...row, state: "manual", controlKey: current.controlKey, requestKey: current.requestKey });
      }
    }
  }

  async restoreLogins(checking: (id: string) => boolean, restored: Promise<unknown>): Promise<void> {
    // A startup check temporarily blocks an added account, even if its reset is already due.
    for (const row of this.store.all()) {
      if (row.ownerDeviceId === this.deps.deviceId() && row.state === "waiting" && checking(row.selection.instanceId)) this.restoring.add(row.id);
    }
    this.verifyLogins();
    if (!this.restoring.size) return;
    await restored;
    for (const id of this.restoring) {
      const row = this.store.get(id);
      if (!row || row.ownerDeviceId !== this.deps.deviceId() || this.sameLogin(row)) continue;
      // A changed sign-in also changes the account configuration. Keep the manual prompt
      // through reconciliation, without ever rebinding an automatic continuation.
      const current = this.deps.current(row.botId, row.selection.instanceId);
      this.save({ ...row, state: "manual", controlKey: current?.controlKey ?? row.controlKey, requestKey: current?.requestKey });
    }
    this.restoring.clear();
    await this.tick();
  }

  verifyLogins(instanceId?: string): void {
    for (const row of this.store.all()) {
      if (row.ownerDeviceId !== this.deps.deviceId() || row.state === "manual" || (instanceId && row.selection.instanceId !== instanceId)) continue;
      if (!this.restoring.has(row.id) && !this.sameLogin(row)) this.save({ ...row, state: "manual" });
    }
  }

  private reconcileControl(row: LimitWait) {
    if (this.valid(row)) return true;
    const current = this.deps.current(row.botId, row.selection.instanceId);
    const sameRequest = row.requestKey && current?.requestKey === row.requestKey;
    const beforeHandoff = row.state === "manual" && row.priorControlKey === current?.controlKey && !!row.priorControlKey;
    if (current?.threadId === row.threadId && (sameRequest || beforeHandoff) && this.now() < row.expiresAt) {
      // Main changed under another wait, or a crash separated the write and rekey.
      this.save({ ...row, state: "manual", priorControlKey: undefined, controlKey: current.controlKey });
    } else this.cancel(row.botId, row.id);
    return false;
  }

  private sameLogin(row: LimitWait): boolean {
    if (this.deps.rotation) {
      const slot = this.deps.rotation.login(row.selection.instanceId);
      const expected = this.continuation(row.id)?.slot;
      return Boolean(slot && (!expected || sameLogin(expected, slot)) && slot.loginKey === row.loginKey && slot.generation === row.generation && this.deps.rotation.allowed(slot));
    }
    return this.deps.loginKey?.(row.selection.instanceId) === row.loginKey;
  }

  canDispatch(id: string, selection: ModelSelection): boolean {
    const row = this.store.get(id);
    if (!row || row.state !== "dispatching" || this.faulted.has(id)) return false;
    if (this.valid(row) && sameModelSelection(row.selection, selection)) {
      const slot = this.deps.rotation?.login(selection.instanceId);
      if (this.sameLogin(row) && this.deps.rotation?.current(row) !== false && (!slot || !this.conflicts(slot, id))) return true;
      this.dispatchFailed(id);
      return false;
    }
    this.cancel(row.botId, id);
    return false;
  }

  dispatchFailed(id: string): void {
    const row = this.store.get(id);
    if (row?.state === "dispatching") { this.turns.delete(row.threadId); this.save({ ...row, state: "manual" }); }
  }

  tick(): Promise<void> {
    this.wake(this.now());
    if (!this.pulse) this.pulse = this.check().finally(() => { this.pulse = undefined; });
    return this.pulse;
  }

  private valid(row: LimitWait): boolean {
    const current = this.deps.current(row.botId, row.selection.instanceId);
    const transition = this.chains.get(row.id)?.transition;
    return row.ownerDeviceId === this.deps.deviceId() && current?.threadId === row.threadId &&
      (!row.requestKey || current.requestKey === row.requestKey) &&
      (current.controlKey === row.controlKey || (transition?.from === row && current.controlKey === transition.controlKey)) && this.now() < row.expiresAt;
  }

  private save(row: LimitWait, remove = false): boolean {
    const held = this.held(row.botId);
    if (row.state === "waiting" && (row.nextCheckAt >= row.expiresAt || this.deps.canRead?.(row.selection) === false)) row = { ...row, state: "manual" };
    try { this.store.set(row, remove); this.faulted.delete(row.id); }
    catch (error) { this.faulted.set(row.id, row.botId); console.error("limit-waits: save failed", error); }
    const finishedAccount = remove && !this.faulted.has(row.id) ? this.continuation(row.id)?.started : undefined;
    if (remove || row.state !== "dispatching" || this.faulted.has(row.id)) this.chains.delete(row.id);
    const view = this.view(row);
    if (remove && !this.faulted.has(row.id)) {
      view.state = "finished";
      view.cancelable = false;
      if (finishedAccount) view.account = finishedAccount;
    }
    this.deps.changed?.(row, view);
    if (held && !this.held(row.botId)) this.deps.released?.(row);
    return !this.faulted.has(row.id);
  }

  private async dispatch(claimed: LimitWait): Promise<void> {
    if (!this.canDispatch(claimed.id, claimed.selection)) return;
    this.lastDispatch.set(claimed.selection.instanceId, this.now());
    try { await this.deps.dispatch(claimed, TASK_RESUME_PROMPT + (this.continuation(claimed.id) ? " Verify uncertain external actions before repeating them." : "")); }
    catch { if (this.store.get(claimed.id) === claimed) this.dispatchFailed(claimed.id); }
  }

  private async check(): Promise<void> {
    for (const row of this.store.all()) {
      if (row.ownerDeviceId !== this.deps.deviceId() || this.faulted.has(row.id) || this.restoring.has(row.id)) continue;
      if (!this.reconcileControl(row)) continue;
      if (row.state === "waiting" && this.deps.canRead?.(row.selection) === false) { this.save({ ...row, state: "manual" }); continue; }
      if (row.state !== "waiting" || this.now() < row.nextCheckAt || this.deps.current(row.botId)?.busy) continue;
      if (!this.sameLogin(row)) { this.save({ ...row, state: "manual" }); continue; }
      const rotation = this.deps.rotation;
      const slot = rotation?.login(row.selection.instanceId);
      if (rotation) {
        if (!slot || this.conflicts(slot, row.id)) continue;
        const verified = await rotation.verify(slot);
        if (this.store.get(row.id) !== row || !this.valid(row)) continue;
        if (!verified || !this.sameLogin(row) || !rotation.current(row)) { this.save({ ...row, state: "manual" }); continue; }
      }
      // A read this check joined, or a Claude CLI answer from its own save, counts once it postdates the reset.
      const since = Math.max(row.resetsAt ?? this.now(), (this.lastDispatch.get(row.selection.instanceId) ?? 0) + 1);
      const read = slot ? this.deps.usage(row, { identity: slot.identity, valid: () =>
        this.store.get(row.id) === row && this.sameLogin(row) && this.valid(row) && !this.conflicts(slot, row.id) }) : this.deps.usage(row);
      const result = await read.catch(() => ({ retryAt: this.now() + MARGIN }));
      if (this.store.get(row.id) !== row || this.faulted.has(row.id) || !this.valid(row) || this.deps.current(row.botId, row.selection.instanceId)?.busy) continue;
      if (!this.sameLogin(row)) { this.save({ ...row, state: "manual" }); continue; }
      const report = "report" in result ? result.report : undefined;
      const windows = report?.windows.filter((window) => applicable(window.id, row.selection.model)) ?? [];
      const observed = Date.parse(report?.observedAt ?? "");
      const spent = windows.filter((window) => window.usedPercent >= 100);
      // A stored reading can only veto: one as recent as the wait's own read with an applicable window spent blocks it.
      const stored = "stored" in result ? result.stored : undefined;
      const vetoed = spent.length === 0 && Date.parse(stored?.observedAt ?? "") >= observed
        && Boolean(stored?.windows.some((window) => applicable(window.id, row.selection.model) && window.usedPercent >= 100));
      const fresh = !("error" in result && result.error) && !vetoed && observed >= since && observed <= this.now()
        && (report?.singleWindow || ["five_hour", "seven_day"].every(id => windows.some(window => window.id === id)))
        && windows.length > 0 && row.requiredWindows.filter((id) => applicable(id, row.selection.model)).every((id) => windows.some((window) => window.id === id))
        && windows.every((window) => Number.isFinite(window.usedPercent) && window.usedPercent >= 0);
      const evidence = { ...row, requiredWindows: fresh ? [...new Set([...row.requiredWindows, ...windows.map((window) => window.id)])] : row.requiredWindows };
      if (fresh && spent.length === 0) {
        if (slot && this.conflicts(slot, row.id)) continue;
        const claimed = { ...evidence, state: "dispatching" as const, attempts: row.attempts + 1 };
        if (this.save(claimed)) await this.dispatch(claimed);
      } else if (fresh && spent.length && spent.every((window) => window.resetsAt !== null && window.resetsAt + MARGIN > this.now())) {
        const resetsAt = Math.max(...spent.map((window) => window.resetsAt!));
        this.save({ ...evidence, resetsAt, nextCheckAt: resetsAt + MARGIN, weekly: spent.some((window) => window.id.startsWith("seven_day") || (window.windowMinutes ?? 0) >= 10080) });
      } else if (!fresh && row.resetsAt !== null) {
        this.save({ ...row, nextCheckAt: Math.max(this.now() + MARGIN, result.retryAt) });
      } else {
        const probe = row.resetsAt === null ? row.probe + 1 : row.probe;
        const delay = probe === 0 ? PROBES[0]! : (PROBES[probe] ?? PROBES.at(-1)!) - PROBES[probe - 1]!;
        this.save({ ...row, resetsAt: null, probe, state: probe >= PROBES.length ? "manual" : "waiting", nextCheckAt: Math.max(this.now() + delay * MINUTE, result.retryAt) });
      }
    }
  }
}

// The model-only week each Claude family draws on; null spends only the shared week.
const MODEL_WEEKS: Record<string, string | null> = { fable: null, opus: "seven_day_opus", sonnet: "seven_day_sonnet", haiku: null };

/** undefined: no known family, so every window applies. */
export function modelWeek(model: string): string | null | undefined {
  const family = Object.keys(MODEL_WEEKS).find((name) => model.toLowerCase().includes(name));
  return family === undefined ? undefined : MODEL_WEEKS[family];
}

function applicable(id: string, model: string): boolean {
  const week = modelWeek(model);
  return week === undefined || !Object.values(MODEL_WEEKS).includes(id) || week === id;
}

export function hasCapacity(result: Awaited<ReturnType<Deps["usage"]>>, model: string, since: number, now: number, engine: Login["engine"]) {
  const { report, error, stored } = result;
  if (!report || error) return false;
  const observed = Date.parse(report.observedAt);
  if (!(observed >= since && observed <= now)) return false;
  const windows = report.windows.filter(w => applicable(w.id, model));
  const standard = ["five_hour", "seven_day"].filter(id => windows.some(w => w.id === id));
  return (standard.length === 2 || (engine === "codex" && report.singleWindow === true && standard.length === 1))
    && windows.every(w => Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent < 100)
    && !(stored && Date.parse(stored.observedAt) >= observed && stored.windows.some(w => applicable(w.id, model) && w.usedPercent >= 100));
}
