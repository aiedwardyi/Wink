import { randomUUID } from "node:crypto";

import { sameModelSelection } from "../shared/model-selection.ts";
import { CODEX_ASTRA, PREVIOUS_CODEX_ASTRA } from "../shared/replaced-models.ts";
import { steadyNow } from "../shared/steady-time.ts";
import { modelBucket } from "../shared/usage-limits.ts";
import type { ModelSelection } from "./contracts.ts";
import { exhaustedWindow } from "./drivers/rate-limits.ts";
import { alias, isAstra, planIncludesModel, modelReport, modelWindows, nextEngines, sameLogin, successors, waitChoice, type Chain, type Login, type Rotation } from "./limit-rotation.ts";
import { LimitWaitStore, type LimitWait, type UsageWaitView } from "./limit-wait-store.ts";
import { wakeClock } from "./pc-wake.ts";
import type { RateLimitsReport } from "./rate-limits-store.ts";
import { TASK_RESUME_PROMPT } from "./turn-context.ts";

const MINUTE = 60_000;
const PROBES = [5, 15, 30, 60, 120, 240];
const MARGIN = 30_000;
const WAIT_LIFETIME = 8 * 24 * 60 * MINUTE;
const canTryPrevious = (rotation: Rotation, slot: Login) => slot.engine === "codex" && !slot.keyMode &&
  (rotation.hasModelList?.(slot.id) === false || rotation.offers?.(slot.id, PREVIOUS_CODEX_ASTRA.id) === true);
export type WaitScope = { threadId?: string; origin?: LimitWait["origin"] };
export type ReleaseDetail = { exhausted?: boolean; resetsAt?: number | null };
const immediate = (row: Pick<LimitWait, "origin">) => Boolean(row.origin.routineRunId || row.origin.roomLimitId);
type Current = { threadId: string; controlKey: string; requestKey?: string; busy: boolean };
type Tracked = {
  botId: string; threadId: string; selection: ModelSelection; controlKey: string; requestKey?: string; ownerDeviceId: string;
  origin: LimitWait["origin"]; waitId?: string; loginKey?: string; generation?: number; effectiveModel?: string; modelCap?: boolean; turnId?: string;
  failure?: Pick<LimitWait, "refusedAt" | "resetsAt" | "messageId" | "requiredWindows" | "loginKey" | "refused" | "planModel">;
  rejection?: { messageId: string; saved?: Promise<void> };
  promotion?: { from: Login; to: Login };
};
type Recovery = { valid(): boolean; resume: boolean; switched: boolean };
type Handoff = { selection: ModelSelection; loginKey: string; controlKey: string; activate(): void };
type Scan = { sameEngine?: boolean; modelCap?: boolean; first?: boolean; follow?: boolean };
type Deps = {
  file?: string; store?: LimitWaitStore; now?(): number; deviceId(): string;
  current(botId: string, instanceId?: string, scope?: WaitScope): Current | null;
  canRead?(selection: ModelSelection): boolean;
  /** The bot list is there but did not load, so a missing bot is not a deleted one. */
  unread?(): boolean;
  /** undefined for engines without a binding, null for an unverified login. */
  loginKey?(instanceId: string): string | null | undefined;
  rotation?: Rotation;
  handoff?(row: LimitWait, slots: Login[], refresh?: boolean): Handoff | undefined;
  usage(row: LimitWait, binding?: { identity: string; valid(): boolean }): Promise<{ report?: RateLimitsReport; error?: string; retryAt: number; stored?: RateLimitsReport }>;
  dispatch(row: LimitWait, prompt: string): Promise<void>;
  changed?(row: LimitWait, view?: UsageWaitView): void;
  released?(row: LimitWait, detail?: ReleaseDetail): void;
  /** A signed-out turn found no other account to go on with. */
  stayed?(threadId: string): void;
};

export class LimitWaits {
  readonly store: LimitWaitStore;
  readonly deps: Deps;
  private readonly now: () => number;
  private readonly usageNow: () => number;
  private readonly wake = wakeClock(10_000);
  private readonly turns = new Map<string, Tracked>();
  private readonly restoring = new Set<string>();
  private readonly faulted = new Map<string, string>();
  private readonly chains = new Map<string, Chain>();
  private readonly scans = new Map<string, Promise<void>>();
  private readonly recoveries = new Map<string, { botId: string; work: Promise<boolean>; peerTaskId?: string; turnId?: string }>();
  private pulse?: Promise<void>;

  constructor(deps: Deps) {
    this.deps = deps;
    this.store = deps.store ?? new LimitWaitStore(deps.file);
    this.now = deps.now ?? steadyNow;
    // A usage report and the refusal it follows both need wall time.
    this.usageNow = deps.now ?? Date.now;
  }

  track(botId: string, threadId: string, selection: ModelSelection, waitId?: string, origin: LimitWait["origin"] = {}, binding?: Pick<Tracked, "loginKey" | "generation" | "effectiveModel">): void {
    const current = this.currentFor(botId, selection.instanceId, { threadId, origin });
    if (current?.threadId !== threadId) return;
    const chain = waitId ? this.chains.get(waitId) : undefined;
    const destination = chain?.destination;
    const from = destination?.promoteFrom && chain?.slots.find(slot => slot.id === destination.promoteFrom);
    const promotion = from && destination ? { from, to: destination.slot } : undefined;
    this.turns.set(threadId, { botId, threadId, selection: { ...selection }, controlKey: current.controlKey, requestKey: current.requestKey,
      ownerDeviceId: this.deps.deviceId(), waitId, origin, promotion, ...binding });
  }

  private currentFor(botId: string, instanceId: string | undefined, scope?: WaitScope): Current | null {
    return this.deps.current(botId, instanceId, scope);
  }

  bind(threadId: string, turnId?: string): void {
    const turn = this.turns.get(threadId);
    if (turn) turn.turnId = turnId;
  }

  untrack(threadId: string): void {
    const turn = this.turns.get(threadId);
    if (turn && !turn.turnId) this.turns.delete(threadId);
  }

  pendingFailure(threadId: string, turnId: string | undefined): boolean {
    const turn = this.turns.get(threadId);
    return Boolean(turn && turn.turnId === turnId && (turn.failure || (turn.waitId && this.chains.get(turn.waitId)?.rejected)));
  }

  /** The ended turn's work may still go on under another account or AI, or after a reset. */
  unsettled(threadId: string, turnId: string | undefined): boolean {
    return this.pendingFailure(threadId, turnId) || Boolean(this.turns.get(threadId)?.turnId === turnId && this.turns.get(threadId)?.rejection);
  }

  /** The work is on its way to another account or AI, not waiting for a reset. With `peerTaskId` or `turnId`, only that teammate's job or ended turn counts. */
  moving(threadId: string, peerTaskId?: string, turnId?: string): boolean {
    const counts = (task?: string, ended?: string) => (!peerTaskId || task === peerTaskId) && (!turnId || ended === turnId);
    const recovery = this.recoveries.get(threadId);
    return Boolean(recovery && counts(recovery.peerTaskId, recovery.turnId)) || this.store.all().some(row => row.threadId === threadId && row.state === "dispatching" && !this.faulted.has(row.id) && counts(row.origin.peerTaskId, row.turnId));
  }

  /** The ended turn whose work this chat's turn goes on with, until `settled`. */
  resumes(threadId: string): string | undefined {
    const waitId = this.turns.get(threadId)?.waitId;
    return waitId && this.store.get(waitId)?.turnId;
  }

  /** The teammate's job this turn works on, until `settled`. */
  peerTask(threadId: string, turnId: string | undefined): string | undefined {
    const turn = this.turns.get(threadId);
    return turn?.turnId === turnId ? turn?.origin.peerTaskId : undefined;
  }

  continuation(id?: string) {
    return id ? this.chains.get(id)?.destination : undefined;
  }

  started(id: string, selection: ModelSelection) {
    const destination = this.continuation(id);
    const row = this.store.get(id);
    if (row && destination && !destination.started && sameModelSelection(destination.selection, selection) && this.deps.rotation) {
      destination.started = this.deps.rotation.label(destination.slot, row);
      this.show(row);
    }
  }

  private terminal(id: string) {
    const engine = this.continuation(id)?.slot.engine;
    return engine && engine !== "claude" && engine !== "codex";
  }

  refusedGuess(threadId: string, turnId: string | undefined, loginKey?: string, effectiveModel?: string) {
    const turn = this.turns.get(threadId);
    if (!turn?.waitId || turn.turnId !== turnId || !this.chains.get(turn.waitId)?.beforeGuess) return false;
    const row = this.store.get(turn.waitId);
    if (row?.state !== "dispatching") return false;
    this.failed(threadId, turnId, { resetsAt: null, planModel: true }, row.messageId, [], loginKey ?? row.loginKey, effectiveModel);
    return true;
  }

  tryingBackup(threadId: string, turnId: string | undefined) {
    const turn = this.turns.get(threadId);
    return Boolean(turn?.waitId && turn.turnId === turnId && this.store.get(turn.waitId)?.declined?.length);
  }

  messageId(threadId: string, refused = false): string | undefined {
    const id = this.turns.get(threadId)?.waitId;
    return id && (refused || !this.terminal(id)) ? this.store.get(id)?.messageId : undefined;
  }

  failed(threadId: string, turnId: string | undefined, limit: { resetsAt: number | null; model?: boolean; refused?: boolean; planModel?: boolean }, messageId: string, requiredWindows: string[], loginKey?: string, effectiveModel?: string): void {
    const turn = this.turns.get(threadId);
    // A model cap leaves the account windows with room, so with no reset of its own nothing can tell when it lifts.
    if (turn && turn.turnId === turnId && (!limit.model || limit.resetsAt !== null)) {
      turn.modelCap = limit.model;
      if (effectiveModel) turn.effectiveModel = effectiveModel;
      turn.failure = { refusedAt: this.usageNow(), resetsAt: limit.resetsAt, messageId, requiredWindows, loginKey: loginKey ?? turn.loginKey,
        ...(limit.planModel && { planModel: true }), refused: limit.refused || limit.planModel ? turn.selection.instanceId : undefined };
    }
  }

  signedOut(threadId: string, turnId: string | undefined, instanceId: string, messageId?: string, saved?: Promise<void>) {
    const turn = this.turns.get(threadId);
    if (!turn || turn.turnId !== turnId || turn.selection.instanceId !== instanceId) return;
    if (!turn.waitId) {
      if (messageId && !immediate(turn)) turn.rejection = { messageId, saved };
      return;
    }
    if (this.terminal(turn.waitId)) return;
    const chain = this.chains.get(turn.waitId);
    const slot = chain?.destination?.slot;
    const row = this.store.get(turn.waitId);
    if (!chain || slot?.id !== instanceId || !row || !this.valid(row)) return;
    // Stopping the account changes its settings. Keep checking the unchanged request against the base.
    const requestKey = this.currentFor(row.botId, slot.base, row)?.requestKey;
    if (requestKey) chain.rejected = { slot, requestKey };
  }

  recover(botId: string, threadId: string, selection: ModelSelection, valid = () => true, turn?: Tracked, resume = false, keepsModel = false): Promise<boolean> {
    const pending = this.recoveries.get(threadId);
    if (pending) return pending.work;
    const rotation = this.deps.rotation;
    const ownerDeviceId = this.deps.deviceId();
    const run = async () => {
      if (turn?.rejection?.saved) await turn.rejection.saved;
      const source = rotation?.signedOut?.(selection.instanceId);
      if (!rotation || !source || rotation.main(source.base) !== source.id ||
          (turn && (turn.ownerDeviceId !== ownerDeviceId || turn.generation !== source.generation))) return false;
      const current = this.currentFor(botId, source.base, { threadId });
      if (current?.threadId !== threadId) return false;
      const now = this.now();
      const row: LimitWait = { id: randomUUID(), botId, threadId, selection, ownerDeviceId, origin: turn?.origin ?? {},
        turnId: turn?.turnId ?? "", messageId: turn?.rejection?.messageId ?? "", effectiveModel: turn?.effectiveModel,
        controlKey: current.controlKey, requestKey: current.requestKey, state: "dispatching", createdAt: now, expiresAt: now + WAIT_LIFETIME,
        attempts: 0, probe: 0, nextCheckAt: 0, weekly: false, resetsAt: null, requiredWindows: [] };
      const slots = rotation.snapshot(undefined, source);
      const chain: Chain = { slots: keepsModel && source.free ? slots.filter(slot => slot.base === source.base) : slots, attempted: new Set(), visited: new Set() };
      const recovery: Recovery = { switched: false, resume, valid: () => {
        const live = this.currentFor(botId, source.base, row);
        return this.recoveries.get(threadId)?.work === work && valid() && this.deps.deviceId() === ownerDeviceId &&
          live?.threadId === threadId && live.requestKey === row.requestKey && !this.held(botId);
      } };
      await this.serialize(source.base, () => this.advance(row, chain, {}, recovery));
      return recovery.switched;
    };
    const work: Promise<boolean> = Promise.resolve().then(run).catch(() => false).finally(() => {
      if (this.recoveries.get(threadId)?.work === work) this.recoveries.delete(threadId);
    });
    this.recoveries.set(threadId, { botId, work, peerTaskId: resume ? turn?.origin.peerTaskId : undefined, turnId: turn?.turnId });
    return work;
  }

  settled(threadId: string, turnId: string | undefined, ok: boolean, interrupted = false, promptAccepted = false, safetyRefusal = false): void {
    const turn = this.turns.get(threadId);
    if (!turn || turn.turnId !== turnId) return;
    this.turns.delete(threadId);
    if (safetyRefusal) {
      const previous = turn.waitId && this.store.get(turn.waitId);
      if (previous && previous.state === "dispatching") this.save(previous, true);
      return;
    }
    if (turn.rejection && !ok && !interrupted) {
      void this.recover(turn.botId, threadId, turn.selection, () => !this.currentFor(turn.botId, undefined, turn)?.busy, turn, !promptAccepted)
        .then(() => { if (!this.moving(threadId)) this.deps.stayed?.(threadId); });
      return;
    }
    const previous = turn.waitId ? this.store.get(turn.waitId) : undefined;
    if (previous && previous.state !== "dispatching") return;
    if (ok && !interrupted && this.answered(turn, previous)) return;
    if (previous && this.terminal(previous.id) && (ok || interrupted || !turn.failure?.refused)) {
      this.save(previous, true);
      return;
    }
    const chain = previous && this.chains.get(previous.id);
    if (previous && chain?.rejected && !ok && !interrupted && !promptAccepted) {
      this.scan({ ...previous, turnId: turnId ?? "" }, {}, chain);
      return;
    }
    if (!turn.failure || ok || interrupted) {
      if (previous) this.save({ ...previous, state: "manual" }, ok || immediate(previous));
      return;
    }
    const current = this.currentFor(turn.botId, turn.selection.instanceId, turn);
    if (current?.threadId !== threadId || (turn.requestKey ? turn.requestKey !== current.requestKey : turn.controlKey !== current.controlKey) || turn.ownerDeviceId !== this.deps.deviceId() || (turn.waitId && !previous)) return;
    const now = this.now();
    const reset = turn.failure.resetsAt;
    const row: LimitWait = { botId: turn.botId, threadId, selection: turn.selection, controlKey: turn.controlKey,
      requestKey: current.requestKey, generation: turn.generation, effectiveModel: turn.effectiveModel,
      ownerDeviceId: turn.ownerDeviceId, origin: turn.origin, ...turn.failure, declined: previous?.declined, turnId: turnId ?? "", id: previous?.id ?? randomUUID(),
      createdAt: previous?.createdAt ?? now, expiresAt: previous?.expiresAt ?? now + WAIT_LIFETIME,
      attempts: previous?.attempts ?? 0, probe: previous?.probe ?? 0, weekly: reset !== null && reset - now > 5 * 60 * MINUTE,
      state: (previous?.attempts ?? 0) >= 3 ? "manual" : "waiting",
      nextCheckAt: reset === null ? now + PROBES[0]! * MINUTE : reset + MARGIN,
    };
    if (previous && previous.loginKey === row.loginKey) row.requiredWindows = [...new Set([...previous.requiredWindows, ...row.requiredWindows])];
    if (this.deps.rotation && (!previous || chain || row.refused)) {
      if (!this.sameLogin(row) || (previous && previous.loginKey !== row.loginKey)) {
        if (immediate(row)) this.chains.delete(row.id);
        const resetsAt = futureReset(row.resetsAt, now) ?? resetFromWindows(this.deps.rotation.stored?.(row.selection.instanceId)?.windows, row.selection.model, now);
        this.save({ ...row, state: "manual" }, immediate(row), immediate(row) ? { exhausted: true, resetsAt } : undefined);
        return;
      }
      this.scan(row, { modelCap: turn.modelCap, first: !previous }, chain);
      return;
    }
    const target = !previous && turn.selection.mode === "automatic" && this.deps.handoff?.(row, []);
    if (!target) {
      if (immediate(row)) {
        const resetsAt = futureReset(row.resetsAt, now) ?? resetFromWindows(this.deps.rotation?.stored?.(row.selection.instanceId)?.windows, row.selection.model, now);
        this.save({ ...row, state: "manual" }, true, { exhausted: true, resetsAt });
        return;
      }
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
      if (this.currentFor(row.botId, undefined, row)?.busy) this.dispatchFailed(row.id);
      else void this.dispatch(claimed);
    });
  }

  private answered(turn: Tracked, row?: LimitWait) {
    const rotation = this.deps.rotation;
    if (!rotation || !turn.promotion) return false;
    const { from, to: slot } = turn.promotion;
    if (rotation.main(slot.base) !== from.id) return false;
    const finish = () => { if (row && this.store.get(row.id) === row) this.save(row, true); };
    // A room or routine can release its task before the serialized Main write runs.
    void rotation.commit(slot.id, () => turn.ownerDeviceId === this.deps.deviceId() && rotation.main(slot.base) === from.id &&
      rotation.allowed(from) && rotation.allowed(slot) && sameLogin(from, rotation.login(from.id, true)) && sameLogin(slot, rotation.login(slot.id)) &&
      rotation.canPromote?.(slot, turn.botId, turn.selection) !== false).then(finish, finish);
    return true;
  }

  private scan(row: LimitWait, options: Scan, previous?: Chain) {
    const rotation = this.deps.rotation!;
    const chain: Chain = previous ?? { slots: rotation.snapshot(row.refused), attempted: new Set(), visited: new Set() };
    chain.destination = undefined;
    const original = row.refused ? chain.beforeGuess : undefined;
    chain.beforeGuess = undefined;
    const claim: LimitWait = { ...(original ?? row), state: "dispatching" };
    const source = row.refused === row.selection.instanceId && chain.slots.find(slot => slot.id === row.refused);
    if (source && !source.keyMode && (row.planModel || source.engine === "claude" || source.engine === "codex")) {
      const { id, loginKey, generation } = source;
      const model = row.effectiveModel ?? row.selection.model;
      if (row.planModel && model === CODEX_ASTRA.id && canTryPrevious(rotation, source)) (chain.previousAstra ??= []).push(source);
      claim.declined = [...(row.declined ?? []), { id, loginKey, generation, model, at: row.refusedAt ?? this.now() }];
    }
    this.chains.set(row.id, chain);
    if (!this.save(claim)) return;
    // Claude can release its busy flag after declining the old prompt.
    if (options.sameEngine !== undefined && this.currentFor(row.botId, undefined, row)?.busy) {
      chain.afterRelease = () => this.enqueue(claim, chain, options);
    } else this.enqueue(claim, chain, options);
  }

  private enqueue(row: LimitWait, chain: Chain, options: Scan) {
    const base = chain.slots.find(slot => slot.id === row.selection.instanceId)?.base;
    if (!base) {
      const now = this.now();
      const resetsAt = foldReset(chain.earliestReset, futureReset(row.resetsAt, now) ?? resetFromWindows(this.deps.rotation?.stored?.(row.selection.instanceId)?.windows, row.selection.model, now), now);
      return this.dispatchFailed(row.id, undefined, immediate(row) ? { exhausted: true, resetsAt } : undefined);
    }
    void this.serialize(base, () => this.advance(row, chain, options)).catch(() => this.dispatchFailed(row.id));
  }

  private serialize(base: string, scan: () => Promise<void>) {
    // Serialize only the scan and Main change. A continued turn can run for hours.
    const work = (this.scans.get(base) ?? Promise.resolve())
      .then(scan, scan)
      .finally(() => { if (this.scans.get(base) === work) this.scans.delete(base); });
    this.scans.set(base, work);
    return work;
  }

  private async advance(row: LimitWait, chain: Chain, { modelCap, first, follow, sameEngine = true }: Scan, recovery?: Recovery) {
    const rotation = this.deps.rotation!;
    const id = row.id;
    const initial = chain.slots.find(slot => slot.id === row.selection.instanceId);
    if (!initial) {
      const now = this.now();
      const resetsAt = foldReset(chain.earliestReset, futureReset(row.resetsAt, now) ?? resetFromWindows(rotation.stored?.(row.selection.instanceId)?.windows, row.selection.model, now), now);
      return this.dispatchFailed(id, undefined, immediate(row) ? { exhausted: true, resetsAt } : undefined);
    }
    let source = initial;
    const rejected = !!recovery || chain.rejected?.slot === source;
    const wait = () => {
      if (recovery) return;
      if (rejected || row.refused || immediate(row)) {
        return this.dispatchFailed(id, undefined, immediate(row) ? { exhausted: true, resetsAt: futureReset(chain.earliestReset, this.now()) } : undefined);
      }
      const current = this.currentFor(row.botId, source.id, row);
      if (current) this.save({ ...row, state: "waiting", controlKey: current.controlKey });
      else this.dispatchFailed(id);
    };
    const unchanged = (slot: Login) => recovery && slot === source ? sameLogin(slot, rotation.signedOut?.(slot.id)) : rotation.allowed(slot) &&
      (rejected && slot === source ? rotation.stopped?.(slot) === true : sameLogin(slot, rotation.login(slot.id, slot.id === row.refused)));
    let committed: string | undefined;
    const active = () => recovery ? recovery.valid() && unchanged(source) && rotation.main(source.base) === (committed ?? source.id)
      : this.store.get(id) === row && !this.faulted.has(id) && this.valid(row)
      && !this.currentFor(row.botId, undefined, row)?.busy && unchanged(source)
      && (rejected && rotation.main(source.base) === source.id || rotation.current(row, rotation.main(source.base)));
    const stop = () => { if (this.store.get(id) === row) this.dispatchFailed(id); };
    if (!recovery && this.store.get(id) !== row) return;
    if (follow && this.valid(row) && this.sameLogin(row) && !rotation.current(row, rotation.main(source.base))) {
      wait();
      return;
    }
    if (!active() || (!rejected && !this.sameLogin(row))) return stop();
    chain.visited.add(source.base);
    chain.attempted.add(alias(source));
    const sourceNow = this.now();
    const sourceReset = futureReset(row.resetsAt, sourceNow) ?? resetFromWindows(modelWindows(rotation.stored?.(source.id), row.selection.model), row.selection.model, sourceNow);
    chain.earliestReset = foldReset(chain.earliestReset, sourceReset, sourceNow);
    const deadline = sourceNow + 30_000;
    let fallback: Login | undefined;
    let lastResort: { slot: Login; available(): boolean } | undefined;
    const ranPrevious = !row.refused && row.effectiveModel === PREVIOUS_CODEX_ASTRA.id;
    const ready = (slot: Login) => unchanged(slot) && (slot === fallback ? canTryPrevious(rotation, slot) : rotation.eligible(slot, row));
    const guard = (slot: Login) => active() && ready(slot) && this.now() < deadline;
    const checkCapacity = async (candidate: Login, selection: ModelSelection, unlisted: boolean) => {
      const result = await this.deps.usage({ ...row, selection, loginKey: candidate.loginKey, generation: candidate.generation },
        { identity: candidate.identity, valid: () => guard(candidate) });
      const room = (afterSignOut = false) => hasCapacity({ ...result, stored: rotation.stored?.(candidate.id) ?? result.stored },
        selection.model, this.usageNow(), rotation.planCatalog?.(candidate.id), afterSignOut);
      if (!hasCapacity(result, selection.model, this.usageNow(), rotation.planCatalog?.(candidate.id))) {
        if (recovery && unlisted && !lastResort && room(true)) lastResort = { slot: candidate, available: () => room(true) };
        const now = this.now();
        const candidateReset = resetFromWindows(result.report?.windows, selection.model, now)
          ?? resetFromWindows(result.stored?.windows, selection.model, now);
        chain.earliestReset = foldReset(chain.earliestReset, candidateReset, now);
        return;
      }
      return room;
    };
    let handoff: Handoff | undefined;
    let target: Login;
    let promoteFrom: string | undefined;
    let guess = false;
    let selection: ModelSelection;
    let available: (() => boolean) | undefined;
    // Main can move during a read or while the guarded write queues. Each pass consumes
    // a distinct login from the original snapshot, even across an engine change.
    for (;;) {
      if (!active() || this.now() >= deadline) return stop();
      const mainId = rotation.main(source.base);
      const main = chain.slots.find(slot => slot.id === mainId);
      let candidate: Login | undefined;
      let unlisted: Login | undefined;
      let choice = row.selection;
      handoff = undefined;
      fallback = undefined;
      // An account that refused 6.3 may still have 6.2. That comes before any other account, like without one.
      while (!follow && !candidate && chain.previousAstra?.length) {
        fallback = chain.previousAstra.shift()!;
        if (ready(fallback)) candidate = fallback;
      }
      const candidates = !candidate && main && !chain.attempted.has(alias(main)) ? [main] : [];
      if (!candidate && !follow && !modelCap) candidates.push(...successors(chain.slots, main ?? source, chain.attempted));
      for (const slot of candidates) {
        if (!rotation.allowed(slot)) continue;
        // One refused since the snapshot is passed over, not a changed sign-in.
        if (!sameLogin(slot, rotation.login(slot.id, true))) return stop();
        if (!ready(slot)) continue;
        const pick = slot.engine === "codex" ? waitChoice(rotation, slot.id, row.selection) : { selection: row.selection, unlisted: false };
        if (pick.unlisted) {
          // A message that ran on 6.2 waits for its reset instead of guessing.
          if (!rejected && ranPrevious) continue;
          if (!slot.keyMode && !candidate && !unlisted) {
            unlisted = slot;
            choice = pick.selection;
            if (!rejected && row.selection.mode !== "automatic" && rotation.hasModelList?.(slot.id) === false) break;
          }
          continue;
        }
        if (pick.selection.model === PREVIOUS_CODEX_ASTRA.id && candidate) continue;
        candidate = slot;
        choice = pick.selection;
        if (choice.model !== PREVIOUS_CODEX_ASTRA.id) break;
      }
      candidate ??= unlisted;
      if (!candidate && !follow && (!modelCap || (first && row.selection.mode === "automatic"))) {
        for (const login of chain.slots) login.mainId = rotation.main(login.base);
        const others = nextEngines(chain, source);
        const readyOthers = others.filter(ready);
        handoff = this.deps.handoff?.(row, readyOthers, !!recovery);
        if (handoff) {
          const { instanceId } = handoff.selection;
          candidate = others.find(slot => slot.id === instanceId);
          if (!candidate || candidate.loginKey !== handoff.loginKey || !guard(candidate)) return stop();
          const now = this.now();
          for (const passed of others.slice(0, others.indexOf(candidate))) {
            if (passed.base !== candidate.base) chain.visited.add(passed.base);
            chain.attempted.add(alias(passed));
            if (ready(passed)) {
              chain.earliestReset = foldReset(chain.earliestReset, resetFromWindows(rotation.stored?.(passed.id)?.windows, undefined, now), now);
            }
          }
        } else {
          const now = this.now();
          for (const slot of readyOthers) {
            chain.earliestReset = foldReset(chain.earliestReset, resetFromWindows(rotation.stored?.(slot.id)?.windows, undefined, now), now);
          }
        }
      }
      const reserve = candidate ? undefined : lastResort;
      if (reserve) {
        candidate = unlisted = reserve.slot;
        lastResort = undefined;
      }
      if (!candidate) { wait(); return; }
      target = candidate;
      selection = handoff?.selection ?? { ...row.selection, instanceId: target.id, model: target === fallback ? PREVIOUS_CODEX_ASTRA.id : choice.model };
      const before = rotation.main(target.base);
      chain.attempted.add(alias(target));
      const offered = () => target === fallback ? canTryPrevious(rotation, target)
        : target === unlisted || rotation.offers?.(target.id, selection.model) !== false;
      if (!offered()) continue;
      if (!await rotation.verify(target)) {
        if (recovery || target === unlisted) continue;
        return stop();
      }
      if (!guard(target)) return stop();
      const windows = () => modelWindows(rotation.stored?.(target.id), selection.model);
      const unspent = () => !exhaustedWindow(windows(), this.now());
      const capacity = target === fallback ? () => true : reserve?.available ?? (recovery || target.engine === "claude" || target.engine === "codex"
        ? await checkCapacity(target, selection, target === unlisted) : unspent() ? unspent : undefined);
      if (!guard(target)) {
        // tried ahead of a listed one, so its sign-in must not end the search
        if (target === unlisted) continue;
        return stop();
      }
      if (!capacity || !offered()) {
        if (target.engine !== "claude" && target.engine !== "codex") {
          chain.earliestReset = foldReset(chain.earliestReset, resetFromWindows(windows(), undefined, this.now()), this.now());
        }
        continue;
      }
      available = () => capacity() && offered();
      // CLI credentials can change without a settings mutation during the read.
      if ((!rejected && !await rotation.verify(source)) || !guard(target) || !await rotation.verify(target) || !guard(target)) return stop();
      const moved = () => rotation.main(target.base) !== before || rotation.main(source.base) !== mainId;
      const matches = () => {
        if (!handoff) return true;
        const pick = this.deps.handoff?.(row, [{ ...target, mainId: rotation.main(target.base) }]);
        return pick && sameModelSelection(pick.selection, selection) && pick.controlKey === handoff.controlKey;
      };
      // OpenAI can refuse an Astra that the account's list names.
      guess = !handoff && target.engine === "codex" && !target.keyMode && isAstra(selection.model);
      const afterAnswer = row.declined?.length || (guess && !rejected && !source.keyMode);
      promoteFrom = afterAnswer && target.id !== before ? before : undefined;
      if (!promoteFrom && target.id !== rotation.main(target.base) && !moved()) {
        let superseded = false;
        let spent = false;
        const hasRoom = available;
        try {
          await rotation.commit(target.id, () => {
            superseded = moved();
            if (superseded || !guard(target)) return false;
            spent = !hasRoom();
            if (spent || !matches()) return false;
            if (source.keyMode && !handoff) {
              // Leaving key mode reloads the base. Bind the claim to the verified login before that reload.
              const requestKey = this.currentFor(row.botId, target.id, row)?.requestKey;
              if (!requestKey) return false;
              row = { ...row, selection, requestKey, controlKey: rotation.control(row, target), loginKey: target.loginKey, generation: target.generation };
              source = target;
              if (!this.save(row)) return false;
            }
            return true;
          });
          if (recovery && !handoff) committed = target.id;
        } catch (error) {
          if (spent && guard(target) && !available()) continue;
          if (!superseded) throw error;
        }
      }
      // Another answer can make this same sign-in Main while its usage is being read.
      if (promoteFrom && rotation.main(target.base) === target.id) promoteFrom = undefined;
      if (rotation.main(target.base) !== (promoteFrom ?? target.id) || (handoff && rotation.main(source.base) !== mainId)) continue;
      if (!guard(target)) return stop();
      if (!available()) continue;
      if (!matches()) return stop();
      break;
    }
    const effectiveModel = target.engine === "codex" && isAstra(selection.model) ? selection.model : row.effectiveModel;
    const to: LimitWait = { ...row, selection, loginKey: target.loginKey, generation: target.generation,
      controlKey: handoff?.controlKey ?? rotation.control(row, target), effectiveModel: handoff ? undefined : effectiveModel,
      requiredWindows: [], probe: 0, resetsAt: null, weekly: false, nextCheckAt: 0 };
    if (recovery) {
      handoff?.activate();
      recovery.switched = true;
      this.deps.changed?.(to, { id, ownerDeviceId: row.ownerDeviceId, state: "finished", weekly: false, resumesAt: null,
        cancelable: false, signedOut: true, ...(source.free && { free: true }), account: rotation.label(target, row) });
      if (!recovery.resume) return;
      this.chains.set(id, chain);
      if (!this.save(to)) return;
    } else if (handoff) {
      // The bot patch broadcasts synchronously. Persist its exact destination first.
      const priorControlKey = this.currentFor(row.botId, target.id, row)?.controlKey;
      if (!priorControlKey) return stop();
      if (!this.save({ ...to, requestKey: undefined, priorControlKey })) return;
      if (!unchanged(target) || !unchanged(source) || this.chains.get(id) !== chain) return this.dispatchFailed(id);
      handoff.activate();
    }
    const current = this.currentFor(row.botId, target.id, row);
    if (this.store.get(id)?.state !== "dispatching" || this.chains.get(id) !== chain) return;
    if (!current || current.busy) return this.dispatchFailed(id);
    const claimed = { ...to, requestKey: current.requestKey };
    if (!this.valid(claimed) || !rotation.current(claimed, promoteFrom) || !unchanged(target) || !unchanged(source)) return this.dispatchFailed(id);
    chain.rejected = undefined;
    if (guess && !rejected && !row.refused && !immediate(row)) chain.beforeGuess = row;
    if (!this.save(claimed)) return;
    chain.destination = { slot: target, selection, sameEngine: !handoff && sameEngine, available, promoteFrom };
    this.reconcile();
    void this.dispatch(claimed);
  }

  held(botId: string, threadId?: string): boolean { return this.store.all().some((row) => row.botId === botId && (!threadId || row.threadId === threadId) && !this.faulted.has(row.id) && (row.state === "waiting" || row.state === "dispatching")); }

  holdingRun(runId: string): boolean { return this.store.all().some((row) => row.origin.routineRunId === runId && !this.faulted.has(row.id) && row.state === "dispatching"); }

  holdingRoom(roomLimitId: string): boolean { return this.store.all().some((row) => row.origin.roomLimitId === roomLimitId && !this.faulted.has(row.id) && row.state === "dispatching"); }

  view(row: LimitWait): UsageWaitView {
    const account = this.continuation(row.id)?.started;
    return { id: row.id, ownerDeviceId: row.ownerDeviceId, state: this.faulted.has(row.id) ? "manual" : row.state,
      weekly: row.weekly, resumesAt: row.resetsAt === null ? null : row.nextCheckAt,
      ...(account ? { account } : this.chains.has(row.id) ? { scanning: true } : {}),
    };
  }

  private show(row: LimitWait, view = this.view(row)) {
    // A refusal or routine has no reset wait to announce: the provider's own words stay until the turn goes on.
    this.deps.changed?.(row, (row.refused || immediate(row)) && !view.account ? undefined : view);
  }

  cancel(botId: string, waitId?: string, preserveTurn = false, match?: (row: Pick<LimitWait, "origin">) => boolean): void {
    if (!waitId) for (const [thread, pending] of this.recoveries) if (pending.botId === botId) this.recoveries.delete(thread);
    const target = waitId ? this.store.all().find((row) => row.id === waitId && row.botId === botId && row.ownerDeviceId === this.deps.deviceId()) : undefined;
    if (waitId && !target) return;
    for (const [id, bot] of this.faulted) {
      const row = this.store.get(id);
      if (bot === botId && (!waitId || id === waitId) && (!match || !row || match(row))) this.faulted.delete(id);
    }
    for (const [thread, turn] of this.turns) if (turn.botId === botId && (
      waitId
        ? (turn.waitId === waitId || (target && thread === target.threadId && turn.origin.routineRunId === target.origin.routineRunId && turn.origin.roomLimitId === target.origin.roomLimitId))
        : (!match || match(turn))
    )) {
      const current = preserveTurn ? this.currentFor(botId, turn.selection.instanceId, turn) : null;
      if (current?.threadId === thread) { turn.controlKey = current.controlKey; turn.requestKey = current.requestKey; turn.waitId = undefined; }
      else this.turns.delete(thread);
    }
    for (const row of this.store.all()) if (row.botId === botId && (!waitId || row.id === waitId) && (!match || match(row)) && row.ownerDeviceId === this.deps.deviceId()) {
      if (!this.save({ ...row, state: "manual" }, true)) throw new Error("Usage wait cancellation could not be saved");
    }
  }

  reconcile(): void {
    for (const row of this.store.all()) {
      if (row.ownerDeviceId !== this.deps.deviceId() || this.restoring.has(row.id)) continue;
      if (this.store.get(row.id) !== row || !this.reconcileControl(row)) continue;
      if (row.state === "waiting" && this.deps.canRead?.(row.selection) === false) this.save({ ...row, state: "manual" });
      else this.show(row);
    }
  }

  invalidateAccount(instanceId: string): void {
    for (const row of this.store.all()) {
      if (row.selection.instanceId !== instanceId || this.restoring.has(row.id) || row.ownerDeviceId !== this.deps.deviceId()) continue;
      if (!this.deps.rotation) this.cancel(row.botId, row.id);
      else {
        const current = this.currentFor(row.botId, instanceId, row);
        if (current?.threadId === row.threadId) this.save({ ...row, state: "manual", controlKey: current.controlKey, requestKey: current.requestKey }, immediate(row));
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
      const current = this.currentFor(row.botId, row.selection.instanceId, row);
      this.save({ ...row, state: "manual", controlKey: current?.controlKey ?? row.controlKey, requestKey: current?.requestKey });
    }
    this.restoring.clear();
    await this.tick();
  }

  verifyLogins(instanceId?: string): void {
    for (const row of this.store.all()) {
      if (row.ownerDeviceId !== this.deps.deviceId() || row.state === "manual" || (instanceId && row.selection.instanceId !== instanceId)) continue;
      if (!this.restoring.has(row.id) && !this.chains.get(row.id)?.rejected && !this.sameLogin(row)) this.save({ ...row, state: "manual" }, immediate(row));
    }
  }

  private reconcileControl(row: LimitWait) {
    if (this.deps.unread?.()) return false;
    if (this.valid(row)) {
      const chain = this.chains.get(row.id);
      if (chain?.afterRelease && !this.currentFor(row.botId, undefined, row)?.busy) {
        const start = chain.afterRelease;
        chain.afterRelease = undefined;
        start();
      }
      if (this.deps.rotation && row.state === "waiting" && !this.faulted.has(row.id)) {
        const current = this.currentFor(row.botId, row.selection.instanceId, row);
        if (current && !current.busy && current.controlKey !== row.controlKey) {
          this.scan(row, { follow: true });
          return false;
        }
      }
      return true;
    }
    const current = this.currentFor(row.botId, row.selection.instanceId, row);
    const beforeHandoff = row.state === "manual" && row.priorControlKey === current?.controlKey && !!row.priorControlKey;
    if (current?.threadId === row.threadId && beforeHandoff && this.now() < row.expiresAt) {
      // A crash separated the handoff claim and the bot patch.
      this.save({ ...row, state: "manual", priorControlKey: undefined, controlKey: current.controlKey });
    } else this.cancel(row.botId, row.id);
    return false;
  }

  private sameLogin(row: LimitWait): boolean {
    if (this.deps.rotation) {
      const slot = this.deps.rotation.login(row.selection.instanceId, row.selection.instanceId === row.refused);
      const expected = this.continuation(row.id)?.slot;
      return Boolean(slot && (!expected || sameLogin(expected, slot)) && slot.loginKey === row.loginKey && slot.generation === row.generation && this.deps.rotation.allowed(slot));
    }
    return this.deps.loginKey?.(row.selection.instanceId) === row.loginKey;
  }

  private currentLogin(row: LimitWait) {
    const rotation = this.deps.rotation;
    if (!rotation) return true;
    const candidate = this.continuation(row.id);
    if (candidate?.promoteFrom) {
      const main = rotation.main(candidate.slot.base);
      return (main === candidate.promoteFrom || main === candidate.slot.id) && rotation.current(row, main) && rotation.eligible(candidate.slot, row);
    }
    if (rotation.current(row)) return true;
    // A reset can reopen the original login without changing Main back for everyone.
    const slot = rotation.login(row.selection.instanceId);
    return !!slot && !this.chains.has(row.id) && row.controlKey === this.currentFor(row.botId, slot.id, row)?.controlKey
      && rotation.current(row, rotation.main(slot.base)) && rotation.eligible(slot, row);
  }

  canDispatch(id: string, selection: ModelSelection, expected?: LimitWait): boolean {
    const row = this.store.get(id);
    if (!row || (expected && row !== expected) || row.state !== "dispatching" || this.faulted.has(id)) return false;
    if (this.valid(row) && sameModelSelection(row.selection, selection)) {
      if (this.sameLogin(row)) {
        const chain = this.chains.get(id);
        const destination = chain?.destination;
        const rotation = this.deps.rotation;
        const current = this.currentLogin(row);
        if (current && (!destination || destination.started || destination.available())) return true;
        if (rotation && chain && destination && !destination.started &&
            (current || (!this.terminal(id) && rotation.main(destination.slot.base) !== destination.slot.id))) {
          this.turns.delete(row.threadId);
          this.scan(row, { sameEngine: destination.sameEngine }, chain);
          return false;
        }
      }
      this.dispatchFailed(id);
      return false;
    }
    this.cancel(row.botId, id);
    return false;
  }

  dispatchFailed(id: string, expected?: LimitWait, detail?: ReleaseDetail): void {
    const row = this.store.get(id);
    if ((!expected || row === expected) && row?.state === "dispatching") {
      this.turns.delete(row.threadId);
      if (immediate(row)) this.chains.delete(row.id);
      this.save({ ...row, state: "manual" }, immediate(row), detail);
    }
  }

  tick(): Promise<void> {
    this.wake();
    if (!this.pulse) this.pulse = this.check().finally(() => { this.pulse = undefined; });
    return this.pulse;
  }

  private valid(row: LimitWait): boolean {
    const rejected = this.chains.get(row.id)?.rejected;
    const leaving = rejected?.slot.id === row.selection.instanceId && row.state === "dispatching";
    const current = this.currentFor(row.botId, leaving ? rejected.slot.base : row.selection.instanceId, row);
    const requestKey = leaving ? rejected.requestKey : row.requestKey;
    return row.ownerDeviceId === this.deps.deviceId() && current?.threadId === row.threadId &&
      (requestKey ? current.requestKey === requestKey : current.controlKey === row.controlKey) && this.now() < row.expiresAt;
  }

  private save(row: LimitWait, remove = false, detail?: ReleaseDetail): boolean {
    const held = this.held(row.botId);
    const previous = immediate(row) ? this.store.get(row.id) : undefined;
    const rowHeld = Boolean(previous && !this.faulted.has(row.id) && (previous.state === "waiting" || previous.state === "dispatching"));
    if (row.state === "waiting" && (immediate(row) || row.nextCheckAt >= row.expiresAt || this.deps.canRead?.(row.selection) === false)) {
      if (immediate(row)) remove = true;
      row = { ...row, state: "manual" };
    }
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
    this.show(row, view);
    const rowStillHeld = Boolean(immediate(row) && !remove && !this.faulted.has(row.id) && (row.state === "waiting" || row.state === "dispatching"));
    if ((held && !this.held(row.botId)) || (rowHeld && !rowStillHeld) || (immediate(row) && detail?.exhausted)) this.deps.released?.(row, detail);
    return !this.faulted.has(row.id);
  }

  private async dispatch(claimed: LimitWait): Promise<void> {
    if (!this.canDispatch(claimed.id, claimed.selection, claimed)) return;
    try { await this.deps.dispatch(claimed, TASK_RESUME_PROMPT + (this.continuation(claimed.id) ? " Keep completed work. Verify uncertain external actions before repeating them." : "")); }
    catch { this.dispatchFailed(claimed.id, claimed); }
  }

  private async check(): Promise<void> {
    for (const row of this.store.all()) {
      if (row.ownerDeviceId !== this.deps.deviceId() || this.faulted.has(row.id) || this.restoring.has(row.id)) continue;
      if (this.store.get(row.id) !== row || !this.reconcileControl(row)) continue;
      if (row.state === "waiting" && this.deps.canRead?.(row.selection) === false) { this.save({ ...row, state: "manual" }); continue; }
      if (row.state !== "waiting" || this.now() < row.nextCheckAt || this.currentFor(row.botId, undefined, row)?.busy) continue;
      if (!this.sameLogin(row)) { this.save({ ...row, state: "manual" }); continue; }
      const rotation = this.deps.rotation;
      const slot = rotation?.login(row.selection.instanceId);
      if (rotation) {
        if (!slot) continue;
        const verified = await rotation.verify(slot);
        if (this.store.get(row.id) !== row || !this.valid(row)) continue;
        if (!verified || !this.sameLogin(row) || !this.currentLogin(row)) { this.save({ ...row, state: "manual" }); continue; }
      }
      // Chats share a CLI reading, but only this chat's own refusal starts its wait.
      const since = row.resetsAt ?? (row.refusedAt ?? row.createdAt) + 1;
      const read = slot ? this.deps.usage(row, { identity: slot.identity, valid: () =>
        this.store.get(row.id) === row && this.sameLogin(row) && this.valid(row) }) : this.deps.usage(row);
      const result = await read.catch(() => ({ retryAt: this.now() + MARGIN }));
      if (this.store.get(row.id) !== row || this.faulted.has(row.id) || !this.valid(row) || this.currentFor(row.botId, row.selection.instanceId, row)?.busy) continue;
      if (!this.sameLogin(row)) { this.save({ ...row, state: "manual" }); continue; }
      const report = "report" in result ? result.report : undefined;
      const selection = rotation && slot?.engine === "codex" && !slot.keyMode &&
        row.effectiveModel === PREVIOUS_CODEX_ASTRA.id && row.selection.model === CODEX_ASTRA.id
        ? waitChoice(rotation, slot.id, row.selection).selection : row.selection;
      const windows = report?.windows.filter((window) => applicable(window.id, selection.model)) ?? [];
      const observed = Date.parse(report?.observedAt ?? "");
      const spent = windows.filter((window) => window.usedPercent >= 100);
      // A stored reading can only veto: one as recent as the wait's own read with an applicable window spent blocks it.
      const stored = "stored" in result ? result.stored : undefined;
      const vetoed = spent.length === 0 && Date.parse(stored?.observedAt ?? "") >= observed
        && Boolean(stored?.windows.some((window) => applicable(window.id, selection.model) && window.usedPercent >= 100));
      // Older Claude waits assumed both standard windows, even on weekly-only plans.
      const required = report?.singleWindow && (slot?.engine === "claude" || (slot?.engine === "codex" && report.planType === "free"))
        ? row.requiredWindows.filter(id => !standard.includes(id)) : row.requiredWindows;
      const fresh = !("error" in result && result.error) && !vetoed && observed >= since && observed <= this.usageNow()
        && complete(report) && required.filter((id) => applicable(id, selection.model)).every((id) => windows.some((window) => window.id === id))
        && windows.every((window) => Number.isFinite(window.usedPercent) && window.usedPercent >= 0);
      const evidence = { ...row, requiredWindows: fresh ? [...new Set([...required, ...windows.map((window) => window.id)])] : row.requiredWindows };
      if (fresh && !planIncludesModel(report?.planType, selection.model, rotation?.planCatalog?.(selection.instanceId))) {
        this.scan({ ...row, refused: row.selection.instanceId, planModel: true }, {});
      } else if (fresh && spent.length === 0) {
        const claimed = { ...evidence, selection, state: "dispatching" as const, attempts: row.attempts + 1 };
        if (this.save(claimed)) void this.dispatch(claimed);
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

export function applicable(id: string, model: string): boolean {
  if (/^(?:openai::)?gpt-/.test(model)) return modelBucket(id, model);
  const week = modelWeek(model);
  return week === undefined || !Object.values(MODEL_WEEKS).includes(id) || week === id;
}

const standard = ["five_hour", "seven_day"];

function complete(report?: RateLimitsReport) {
  if (!report) return false;
  const count = standard.filter(id => report.windows.some(w => w.id === id)).length;
  return count === 2 || (report.singleWindow === true && (count === 1 ||
    (report.planType === "free" && report.windows.some(window => window.windowMinutes === 43_200))));
}

export function hasCapacity(result: Awaited<ReturnType<Deps["usage"]>>, model: string, now: number, catalog?: ReadonlySet<string>, afterSignOut = false) {
  const report = modelReport(result.report, model);
  if (!report || result.error || (!afterSignOut && !planIncludesModel(report.planType, model, catalog))) return false;
  const observed = Date.parse(report.observedAt);
  if (!(observed >= now - 60 * MINUTE && observed <= now)) return false;
  const stored = result.stored === result.report ? undefined : modelReport(result.stored, model);
  return complete({ ...report, windows: report.windows.filter((w) => !(Date.parse(w.observedAt ?? "") < now - 60 * MINUTE)) })
    && (afterSignOut || !stored || Date.parse(stored.observedAt) < observed || planIncludesModel(stored.planType, model, catalog))
    && report.windows.every(w => !applicable(w.id, model) || (Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent < 100))
    && !(stored && Date.parse(stored.observedAt) >= observed && stored.windows.some(w => w.usedPercent >= 100 && applicable(w.id, model)));
}

function futureReset(resetsAt: number | null | undefined, now: number): number | null {
  return resetsAt != null && Number.isFinite(resetsAt) && resetsAt > now ? resetsAt : null;
}

function foldReset(current: number | null | undefined, candidate: number | null, now: number): number | null {
  const next = futureReset(candidate, now);
  if (next === null) return futureReset(current, now);
  const existing = futureReset(current, now);
  return existing === null ? next : Math.min(existing, next);
}

function resetFromWindows(windows: RateLimitsReport["windows"] | undefined, model: string | undefined, now: number): number | null {
  if (!windows?.length) return null;
  const filtered = model ? windows.filter((window) => applicable(window.id, model)) : windows;
  const spent = filtered.filter((window) => window.usedPercent >= 100 && (window.resetsAt === null || window.resetsAt > now));
  if (!spent.length || !spent.every((window) => futureReset(window.resetsAt, now) !== null)) return null;
  return Math.max(...spent.map((window) => window.resetsAt!));
}
