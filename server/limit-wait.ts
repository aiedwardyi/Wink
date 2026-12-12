import { randomUUID } from "node:crypto";

import { sameModelSelection } from "../shared/model-selection.ts";
import type { ModelSelection } from "./contracts.ts";
import { LimitWaitStore, type LimitWait, type UsageWaitView } from "./limit-wait-store.ts";
import { wakeClock } from "./pc-wake.ts";
import type { RateLimitsReport } from "./rate-limits-store.ts";
import { TASK_RESUME_PROMPT } from "./turn-context.ts";

const MINUTE = 60_000;
const PROBES = [5, 15, 30, 60, 120, 240];
const MARGIN = 30_000;
type Current = { threadId: string; controlKey: string; busy: boolean };
type Tracked = { botId: string; threadId: string; selection: ModelSelection; controlKey: string; ownerDeviceId: string; origin: LimitWait["origin"]; waitId?: string; turnId?: string; failure?: Pick<LimitWait, "resetsAt" | "messageId" | "requiredWindows" | "loginKey"> };
type Handoff = { selection: ModelSelection; loginKey: string; controlKey: string; activate(): void };
type Deps = {
  file?: string; store?: LimitWaitStore; now?(): number; deviceId(): string;
  current(botId: string, instanceId?: string): Current | null;
  canRead?(selection: ModelSelection): boolean;
  /** undefined for engines without a binding, null for an unverified login. */
  loginKey?(instanceId: string): string | null | undefined;
  handoff?(row: LimitWait): Handoff | undefined;
  usage(row: LimitWait): Promise<{ report?: RateLimitsReport; error?: string; retryAt: number; stored?: RateLimitsReport }>;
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
  private pulse?: Promise<void>;

  constructor(deps: Deps) {
    this.deps = deps;
    this.store = deps.store ?? new LimitWaitStore(deps.file);
    this.now = deps.now ?? Date.now;
  }

  track(botId: string, threadId: string, selection: ModelSelection, waitId?: string, origin: LimitWait["origin"] = {}): void {
    const current = this.deps.current(botId, selection.instanceId);
    if (current?.threadId === threadId) this.turns.set(threadId, { botId, threadId, selection: { ...selection }, controlKey: current.controlKey, ownerDeviceId: this.deps.deviceId(), waitId, origin });
  }

  bind(threadId: string, turnId?: string): void {
    const turn = this.turns.get(threadId);
    if (turn) turn.turnId = turnId;
  }

  messageId(threadId: string): string | undefined {
    const id = this.turns.get(threadId)?.waitId;
    return id ? this.store.get(id)?.messageId : undefined;
  }

  failed(threadId: string, turnId: string | undefined, limit: { resetsAt: number | null; model?: boolean }, messageId: string, requiredWindows: string[], loginKey?: string): void {
    const turn = this.turns.get(threadId);
    // A model cap leaves the account windows with room, so with no reset of its own nothing can tell when it lifts.
    if (turn && turn.turnId === turnId && (!limit.model || limit.resetsAt !== null)) turn.failure = { resetsAt: limit.resetsAt, messageId, requiredWindows, loginKey };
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
      ownerDeviceId: turn.ownerDeviceId, origin: turn.origin, ...turn.failure, turnId: turnId ?? "", id: previous?.id ?? randomUUID(),
      createdAt: previous?.createdAt ?? now, expiresAt: previous?.expiresAt ?? now + 8 * 24 * 60 * MINUTE,
      attempts: previous?.attempts ?? 0, probe: previous?.probe ?? 0, weekly: reset !== null && reset - now > 5 * 60 * MINUTE,
      state: (previous?.attempts ?? 0) >= 3 ? "manual" : "waiting",
      nextCheckAt: reset === null ? now + PROBES[0]! * MINUTE : reset + MARGIN,
    };
    const target = !previous && turn.selection.mode === "automatic" && this.deps.handoff?.(row);
    if (!target) {
      // Another cap cannot silently drop a previously observed window or
      // rebind an in-flight continuation to a new login.
      if (previous) row.requiredWindows = [...new Set([...previous.requiredWindows, ...row.requiredWindows])];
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

  held(botId: string): boolean { return this.store.all().some((row) => row.botId === botId && !this.faulted.has(row.id) && (row.state === "waiting" || row.state === "dispatching")); }

  view(row: LimitWait): UsageWaitView {
    return { id: row.id, ownerDeviceId: row.ownerDeviceId, state: this.faulted.has(row.id) ? "manual" : row.state, weekly: row.weekly, resumesAt: row.resetsAt === null ? null : row.nextCheckAt };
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
      if (!this.valid(row)) this.cancel(row.botId, row.id);
      else if (row.state === "waiting" && this.deps.canRead?.(row.selection) === false) this.save({ ...row, state: "manual" });
      else this.deps.changed?.(row, this.view(row));
    }
  }

  invalidateAccount(instanceId: string): void {
    for (const row of this.store.all()) {
      if (row.selection.instanceId === instanceId && !this.restoring.has(row.id)) this.cancel(row.botId, row.id);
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
      this.save({ ...row, state: "manual", controlKey: current?.controlKey ?? row.controlKey });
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

  private sameLogin(row: LimitWait): boolean {
    return this.deps.loginKey?.(row.selection.instanceId) === row.loginKey;
  }

  canDispatch(id: string, selection: ModelSelection): boolean {
    const row = this.store.get(id);
    if (!row || row.state !== "dispatching" || this.faulted.has(id)) return false;
    if (this.valid(row) && sameModelSelection(row.selection, selection)) {
      if (this.sameLogin(row)) return true;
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
    return row.ownerDeviceId === this.deps.deviceId() && current?.threadId === row.threadId && current.controlKey === row.controlKey && this.now() < row.expiresAt;
  }

  private save(row: LimitWait, remove = false): boolean {
    const held = this.held(row.botId);
    if (row.state === "waiting" && (row.nextCheckAt >= row.expiresAt || this.deps.canRead?.(row.selection) === false)) row = { ...row, state: "manual" };
    try { this.store.set(row, remove); this.faulted.delete(row.id); }
    catch (error) { this.faulted.set(row.id, row.botId); console.error("limit-waits: save failed", error); }
    this.deps.changed?.(row, { ...this.view(row), ...(remove ? { state: "finished" as const, cancelable: false } : {}) });
    if (held && !this.held(row.botId)) this.deps.released?.(row);
    return !this.faulted.has(row.id);
  }

  private async dispatch(claimed: LimitWait): Promise<void> {
    if (!this.canDispatch(claimed.id, claimed.selection)) return;
    this.lastDispatch.set(claimed.selection.instanceId, this.now());
    try { await this.deps.dispatch(claimed, TASK_RESUME_PROMPT); }
    catch { if (this.store.get(claimed.id) === claimed) this.dispatchFailed(claimed.id); }
  }

  private async check(): Promise<void> {
    for (const row of this.store.all()) {
      if (row.ownerDeviceId !== this.deps.deviceId() || this.faulted.has(row.id) || this.restoring.has(row.id)) continue;
      if (!this.valid(row)) { this.cancel(row.botId, row.id); continue; }
      if (row.state === "waiting" && this.deps.canRead?.(row.selection) === false) { this.save({ ...row, state: "manual" }); continue; }
      if (row.state !== "waiting" || this.now() < row.nextCheckAt || this.deps.current(row.botId)?.busy) continue;
      if (!this.sameLogin(row)) { this.save({ ...row, state: "manual" }); continue; }
      // A read this check joined, or a Claude CLI answer from its own save, counts once it postdates the reset.
      const since = Math.max(row.resetsAt ?? this.now(), (this.lastDispatch.get(row.selection.instanceId) ?? 0) + 1);
      const result = await this.deps.usage(row).catch(() => ({ retryAt: this.now() + MARGIN }));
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
