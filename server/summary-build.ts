import { createHash } from "node:crypto";
import { applicableCompaction, buildCompaction, nativeCycleMoved, planCompaction, planSummaryGrace, repairTarget, type CompactionNeeded, type NativePromptSize } from "./context-compaction.ts";
import type { ProviderInstance } from "./contracts.ts";
import type { Message, Store } from "./store.ts";
import { abortable, logSummaryCall, type SummaryCallContext, type SummaryRepair } from "./summary-repair.ts";
import type { NativePrompt } from "./turn-context.ts";
import { withoutTypedValues } from "./typed-values.ts";
import { goalsOf } from "./workspace.ts";
import type { ContextCompactionV1 } from "../shared/context-compaction.ts";

const MAX_BUILD_RUNS = 2;
const BUILD_RETRY_MS = 10 * 60_000;
const BUILD_CALL_TIMEOUT_MS = 240_000;
const BUILD_RUN_TIMEOUT_MS = 8 * 60_000;
// Good summaries take 23-81 s, so a shorter call only delays the fallback the repair replaces later.
const INLINE_FLOOR_MS = 60_000;
// The engine's own compaction runs slower beside a build call, and a native engine never reads the row back.
const NATIVE_QUIET_MS = 2_000;
// Back-to-back turns are never quiet, so a build parked this long runs at the next settle.
const NATIVE_MAX_WAIT_MS = 30_000;
const digest = (value: Message[] | ContextCompactionV1 | null) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Native replay refreshes the previous row's typed values, which the build derives from the messages again.
const previousKey = (value: ContextCompactionV1 | null, replay?: boolean) =>
  digest(value && replay ? { ...value, summary: withoutTypedValues(value.summary) } : value);
const prefixKey = (messages: Message[], previousId?: string | null) => digest(messages.map((message) =>
  message.kind === "screen" ? { ...message, png: undefined } : message.id === previousId ? { ...message, compaction: undefined } : message));

type BuildInstance = Pick<ProviderInstance, "driverKind" | "generateText" | "textModel" | "textTimeoutMs">;

/** What the next send would hand prepareModelContext for this path. */
interface SendInputs {
  instance: BuildInstance;
  contextWindow: number;
  taskRecordText: string;
  excludeIds?: ReadonlySet<string>;
  reserveTokens?: number;
  holdForReplay?: boolean;
  nativeAt?: number | null;
  /** the live session a job's captured prompt must still belong to */
  cursor?: unknown;
}

export interface SummaryBuildDeps {
  store: Pick<Store, "activePath" | "activeLeaf" | "messagesFor" | "appendCompaction" | "taskByThread"> & Partial<Pick<Store, "onChange">>;
  sendInputs(botId: string, threadId: string, messages: Message[]): Promise<SendInputs | null | undefined>;
  busy(botId: string, threadId: string): boolean;
  repair?: Pick<SummaryRepair, "gaveUp" | "forgetThread" | "forgetBot">;
  userName(): string;
}

export interface SummaryWait {
  threadId: string;
  sendId?: string;
  mode: "skipped" | "waited";
  waitedMs: number;
  reason?: string;
}

export interface SummaryBuild {
  forgetThread(threadId: string): void;
  forgetBot(botId: string): void;
  /** A room turn frees the bot without scheduling a build for the room. */
  onSettled(botId: string, threadId?: string): void;
  /** Build from the resolved chain, after this thread's own run if one is still ending. */
  repairResolved(botId: string, threadId: string): void;
  inflight(threadId: string): boolean;
  allowAppend(threadId: string): void;
  /** This native cycle has its summary; a real prompt that moved starts a new cycle. */
  nativeCycleBuilt(threadId: string, nativePrompt: NativePromptSize | undefined, nativeAt: number | null | undefined): boolean;
  markNativeBuilt(botId: string, threadId: string, last: number): void;
  /** Waits within the inline deadline, or preserves the build for a safe grace turn. */
  settle(
    threadId: string,
    instance: Pick<ProviderInstance, "generateText" | "textTimeoutMs">,
    capMs: number,
    summarizes: () => boolean,
    options?: { sendId?: string; grace?: Parameters<typeof planSummaryGrace>[0]; onWait?: (wait: SummaryWait) => void },
  ): Promise<number>;
  /** Resolves once no build is running; a parked one stays queued. */
  idle(): Promise<void>;
  dispose(): void;
}

interface Built {
  botId: string;
  threadId: string;
  leafId: string;
  leafIndex: number;
  previousId: string | null;
  previousValue: string;
  prefix: string;
  coveredIndex: number;
  compaction: ContextCompactionV1;
  holdForReplay?: boolean;
  nativeLast?: number;
}

/** What a build sends, read when its turn settled: a wait changes when the call runs, never the summary. */
interface Ready {
  instance: BuildInstance;
  taskRecordText: string;
  plan: CompactionNeeded;
  holdForReplay?: boolean;
  nativeLast?: number;
}

interface BuildJob {
  botId: string;
  threadId: string;
  afterRepair: boolean;
  messages: Message[];
  leafId: string | null;
  /** read with `messages`: a queued job can outlast the engine's compaction, and a later size would cancel it */
  settledPrompt: NativePrompt | undefined;
  /** a native build waiting for a chat with no turn; `rests` voids the quiet timers a later settle replaced */
  ready?: Ready;
  parked?: boolean;
  parkedAt?: number;
  rests?: number;
}

interface ActiveRun {
  threadId: string;
  done: Promise<void>;
  controller: AbortController;
}

interface ThreadBuild {
  botId: string;
  budgets?: Map<string, { runs: number; nextAt: number }>;
  timers?: Set<ReturnType<typeof setTimeout>>;
  nativeBuiltAt?: number;
  grace?: boolean;
}

/** The deadline the send's summary call gets after waiting on a build. */
export function inlineDeadlineMs(instance: Pick<ProviderInstance, "textTimeoutMs">, waitedMs: number): number | null {
  if (instance.textTimeoutMs === undefined) return null;
  return waitedMs > 0 ? instance.textTimeoutMs - waitedMs : instance.textTimeoutMs;
}

/** The send's inline summarizer after waiting on a build: the wait comes out of the engine's deadline, and too little left means the deterministic fallback with no call. */
export function inlineSummarizer(
  instance: Pick<ProviderInstance, "generateText" | "textTimeoutMs">,
  waitedMs: number,
): ((prompt: string) => Promise<string>) | undefined {
  if (!instance.generateText) return undefined;
  if (waitedMs <= 0) return (prompt) => instance.generateText!(prompt);
  const remaining = inlineDeadlineMs(instance, waitedMs) ?? 0;
  if (remaining < INLINE_FLOOR_MS) return undefined;
  return (prompt) => instance.generateText!(prompt, { timeoutMs: remaining });
}

/** Builds the next send's summary after a turn settles, one at a time app-wide, in memory only. */
export function createSummaryBuild(deps: SummaryBuildDeps): SummaryBuild {
  const threads = new Map<string, ThreadBuild>();
  const held = new Map<string, Built>();
  const afterRepairs = new Map<string, string>();
  const queue: BuildJob[] = [];
  let active: ActiveRun | null = null;
  let disposed = false;

  const track = (botId: string, threadId: string): ThreadBuild => {
    const existing = threads.get(threadId);
    if (existing) return existing;
    const thread = { botId };
    threads.set(threadId, thread);
    return thread;
  };

  const forgetBuild = (threadId: string) => {
    for (const timer of threads.get(threadId)?.timers ?? []) clearTimeout(timer);
    threads.delete(threadId);
    held.delete(threadId);
    afterRepairs.delete(threadId);
    const queued = queue.findIndex((job) => job.threadId === threadId);
    if (queued >= 0) queue.splice(queued, 1);
    if (active?.threadId === threadId) active.controller.abort();
  };

  const forgetThread = (threadId: string) => {
    forgetBuild(threadId);
    deps.repair?.forgetThread(threadId);
  };

  const forgetBot = (botId: string) => {
    for (const [threadId, thread] of threads) if (thread.botId === botId) forgetBuild(threadId);
    deps.repair?.forgetBot(botId);
  };

  const unsubscribe = deps.store.onChange?.((change) => {
    if (change.type === "thread.deleted") forgetThread(change.threadId);
    if (change.type === "bot.deleted") forgetBot(change.botId);
  });

  const nativeCycleBuilt: SummaryBuild["nativeCycleBuilt"] = (threadId, nativePrompt, nativeAt) => {
    const thread = threads.get(threadId);
    if (thread?.nativeBuiltAt === undefined) return false;
    if (nativePrompt && nativeAt && nativeCycleMoved({ last: nativePrompt.last, builtAt: thread.nativeBuiltAt, nativeAt })) delete thread.nativeBuiltAt;
    return thread.nativeBuiltAt !== undefined;
  };

  const eligible = (threadId: string, leafId: string | null) => {
    if (!leafId) return false;
    const budget = threads.get(threadId)?.budgets?.get(leafId);
    return !budget || (budget.runs < MAX_BUILD_RUNS && Date.now() >= budget.nextAt);
  };

  const drop = (built: Built, reason: string) => {
    console.info(`[summary-build] dropped ${JSON.stringify({ botId: built.botId, threadId: built.threadId, reason })}`);
  };

  // Waiting and grace sends append past the captured leaf without changing its prefix.
  const matches = (built: Built, path: Message[], unmoved: boolean): boolean => {
    const leafHolds = unmoved && !threads.get(built.threadId)?.grace ? deps.store.activeLeaf(built.threadId) === built.leafId : path[built.leafIndex]?.id === built.leafId;
    if (!leafHolds) {
      drop(built, "leaf-moved");
      return false;
    }
    const previous = applicableCompaction(path);
    if ((previous?.messageId ?? null) !== built.previousId || previousKey(previous && !("unsupported" in previous) ? previous.value : null, built.holdForReplay) !== built.previousValue) {
      drop(built, "compaction-changed");
      return false;
    }
    if (prefixKey(path.slice(0, built.coveredIndex + 1), built.previousId) !== built.prefix) {
      drop(built, "prefix-changed");
      return false;
    }
    return true;
  };

  const place = (built: Built, unmoved: boolean): boolean => {
    if (!matches(built, deps.store.activePath(built.threadId), unmoved)) return false;
    const thread = threads.get(built.threadId)!;
    delete thread.grace;
    deps.store.appendCompaction(built.threadId, built.compaction);
    if (built.nativeLast !== undefined) thread.nativeBuiltAt = built.nativeLast;
    return true;
  };

  const land = (built: Built): boolean => {
    // The engine compacts at the start of its next turn, so a held row would land after that.
    if (built.nativeLast !== undefined) return place(built, false);
    // Only the send knows whether its full request fits the live Codex session.
    if (built.holdForReplay || deps.busy(built.botId, built.threadId)) {
      held.set(built.threadId, built);
      return true;
    }
    held.delete(built.threadId);
    return place(built, true);
  };

  const later = (threadId: string, ms: number, then: () => void) => {
    const timers = threads.get(threadId)!.timers ??= new Set();
    const timer = setTimeout(() => {
      timers.delete(timer);
      then();
    }, ms);
    timer.unref?.();
    timers.add(timer);
  };

  const retryLater = (botId: string, threadId: string) => later(threadId, BUILD_RETRY_MS, () => enqueue(botId, threadId));

  const unpark = (job: BuildJob) => {
    job.rests = (job.rests ?? 0) + 1;
    job.parked = false;
    pump();
  };

  /** Runs a parked build once its chat has stayed quiet; a turn that starts first keeps it parked. */
  const rest = (job: BuildJob) => {
    const rests = job.rests = (job.rests ?? 0) + 1;
    later(job.threadId, NATIVE_QUIET_MS, () => {
      if (job.rests === rests) unpark(job);
    });
  };

  const park = (job: BuildJob) => {
    job.parked = true;
    job.parkedAt ??= Date.now();
    queue.push(job);
    // busy is bot-wide and only this chat's own turn settles it, so a parked build keeps looking
    rest(job);
  };

  const prepare = async ({ botId, threadId, messages, leafId, settledPrompt, afterRepair }: BuildJob, controller: AbortController): Promise<Ready | null> => {
    if (deps.busy(botId, threadId) && !threads.get(threadId)?.grace) {
      if (afterRepair) afterRepairs.set(threadId, botId);
      return null;
    }
    // a build would chain from the fallback and void its repair
    if (!leafId || !eligible(threadId, leafId) || (repairTarget(messages) && !deps.repair?.gaveUp(messages))) return null;
    const inputs = await deps.sendInputs(botId, threadId, messages);
    if (disposed || controller.signal.aborted || !inputs?.instance.generateText) return null;
    const nativePrompt = inputs.nativeAt && settledPrompt?.cursor === inputs.cursor ? settledPrompt : undefined;
    const planning = {
      messages,
      contextWindow: inputs.contextWindow,
      excludeIds: inputs.excludeIds,
      reserveTokens: inputs.reserveTokens,
      nativeAt: inputs.nativeAt,
      nativePrompt,
      nativeCycleBuilt: nativeCycleBuilt(threadId, nativePrompt, inputs.nativeAt),
      userName: deps.userName(),
      referenceMessages: deps.store.messagesFor(threadId),
    };
    const pending = held.get(threadId);
    const initial = pending?.holdForReplay && !inputs.holdForReplay ? planCompaction(planning) : undefined;
    if (pending?.holdForReplay) {
      if (initial && !initial.needed) {
        held.delete(threadId);
        return null;
      }
      const row: Message = { id: "pending", at: 0, role: "bot", kind: "compaction", compaction: pending.compaction };
      if (matches(pending, messages, false) && !planCompaction({ ...planning, messages: [...messages, row] }).needed) return null;
      held.delete(threadId);
    }
    const plan = initial ?? planCompaction(planning);
    return plan.needed ? { instance: inputs.instance, taskRecordText: inputs.taskRecordText, plan, nativeLast: nativePrompt?.last, holdForReplay: inputs.holdForReplay } : null;
  };

  const run = async (job: BuildJob, controller: AbortController) => {
    const { botId, threadId, messages, leafId } = job;
    const thread = threads.get(threadId)!;
    const ready = job.ready ?? await prepare(job, controller);
    if (!ready || !leafId || controller.signal.aborted) return;
    // every settle looks idle, so only the quiet wait tells a paused chat from one whose next send is on its way
    if (ready.nativeLast !== undefined && (!job.ready || deps.busy(botId, threadId))) return park(Object.assign(job, { ready }));
    const { instance, plan } = ready;
    // the chat or its bot was deleted while this build waited
    if (job.ready && !deps.store.taskByThread(botId, threadId)) return;
    // a send that summarized for itself while this build waited: the row would be dropped after a wasted call
    if (job.ready && (applicableCompaction(deps.store.activePath(threadId))?.messageId ?? null) !== (plan.previous?.messageId ?? null)) {
      delete thread.grace;
      return;
    }
    const coveredIndex = messages.findIndex((message) => message.id === plan.coveredThrough.id);
    const previousId = plan.previous?.messageId ?? null;
    const prefix = prefixKey(messages.slice(0, coveredIndex + 1), previousId);
    const previousValue = previousKey(plan.previous?.value ?? null, ready.holdForReplay);
    const budgets = thread.budgets ??= new Map();
    const runNumber = (budgets.get(leafId)?.runs ?? 0) + 1;
    budgets.set(leafId, { runs: runNumber, nextAt: Number.POSITIVE_INFINITY });
    const timer = setTimeout(() => controller.abort(), BUILD_RUN_TIMEOUT_MS);
    const context: SummaryCallContext = {
      botId,
      threadId,
      phase: "build",
      engine: instance.driverKind,
      model: instance.textModel ?? null,
      run: runNumber,
      deadlineMs: instance.textTimeoutMs === undefined ? null : BUILD_CALL_TIMEOUT_MS,
    };
    const result = await buildCompaction({
      plan,
      messages,
      taskRecordText: ready.taskRecordText,
      goals: () => goalsOf(botId),
      signal: controller.signal,
      summarize: (prompt) =>
        abortable(instance.generateText!(prompt, { timeoutMs: BUILD_CALL_TIMEOUT_MS, signal: controller.signal }), controller.signal),
      onSummaryCall: (record) => logSummaryCall(context, record),
    }).finally(() => clearTimeout(timer));
    if (threads.get(threadId) !== thread) return;
    if (result.status === "ready") {
      land({ botId, threadId, leafId, leafIndex: messages.length - 1, previousId, previousValue, prefix, coveredIndex, compaction: result.compaction, nativeLast: ready.nativeLast, holdForReplay: ready.holdForReplay });
      return;
    }
    delete thread.grace;
    if (runNumber >= MAX_BUILD_RUNS) return;
    budgets.set(leafId, { runs: runNumber, nextAt: Date.now() + BUILD_RETRY_MS });
    retryLater(botId, threadId);
  };

  const pump = () => {
    if (active || disposed) return;
    const at = queue.findIndex((job) => !job.parked);
    if (at < 0) return;
    const next = queue.splice(at, 1)[0]!;
    const current: ActiveRun = { threadId: next.threadId, done: Promise.resolve(), controller: new AbortController() };
    active = current;
    current.done = run(next, current.controller)
      .catch((error) => {
        console.warn(`[summary-build] run failed (${error instanceof Error ? error.name : "error"})`);
      })
      .finally(() => {
        active = null;
        const botId = afterRepairs.get(current.threadId);
        if (botId !== undefined) resumeBuilds(botId);
        pump();
      });
  };

  const inflight = (threadId: string) => (active?.threadId === threadId && threads.has(threadId)) || queue.some((item) => item.threadId === threadId);

  const enqueue = (botId: string, threadId: string, afterRepair = false) => {
    if (disposed) return;
    const pending = held.get(threadId);
    if (pending && !pending.holdForReplay && land(pending)) return;
    const parked = queue.find((item) => item.threadId === threadId && item.parked);
    if (parked) {
      const last = deps.store.taskByThread(botId, threadId)?.nativePrompt?.last ?? Number.POSITIVE_INFINITY;
      // a smaller prompt means the engine has compacted, so the build stops waiting for quiet
      if (last < (parked.ready?.nativeLast ?? 0) || Date.now() - (parked.parkedAt ?? 0) >= NATIVE_MAX_WAIT_MS) unpark(parked);
      else rest(parked);
      return;
    }
    if (inflight(threadId)) return;
    if (deps.busy(botId, threadId)) return;
    const leafId = deps.store.activeLeaf(threadId);
    if (!eligible(threadId, leafId)) return;
    track(botId, threadId);
    queue.push({ botId, threadId, afterRepair, messages: deps.store.activePath(threadId), leafId, settledPrompt: deps.store.taskByThread(botId, threadId)?.nativePrompt });
    pump();
  };

  const resumeBuilds = (botId: string) => {
    for (const [threadId, owner] of afterRepairs) {
      if (owner !== botId || active?.threadId === threadId || deps.busy(botId, threadId)) continue;
      afterRepairs.delete(threadId);
      enqueue(botId, threadId, true);
    }
  };

  return {
    forgetThread,
    forgetBot,
    onSettled(botId, threadId) {
      resumeBuilds(botId);
      if (threadId !== undefined) enqueue(botId, threadId);
    },
    repairResolved(botId, threadId) {
      if (disposed) return;
      // A queued job still sees the fallback from before the repair landed.
      const queued = queue.findIndex((job) => job.threadId === threadId && !job.ready);
      if (queued >= 0) queue.splice(queued, 1);
      track(botId, threadId);
      afterRepairs.set(threadId, botId);
      resumeBuilds(botId);
    },
    allowAppend(threadId) {
      const thread = threads.get(threadId);
      if (thread && (inflight(threadId) || held.has(threadId))) thread.grace = true;
    },
    inflight,
    nativeCycleBuilt,
    markNativeBuilt: (botId, threadId, last) => { track(botId, threadId).nativeBuiltAt = last; },
    async settle(threadId, instance, capMs, summarizes, options) {
      const queued = queue.findIndex((item) => item.threadId === threadId);
      const current = active?.threadId === threadId ? active : null;
      const thread = threads.get(threadId);
      if (!thread || (!current && queued < 0 && !held.has(threadId))) return 0;
      const onlyReplay = !current && queued < 0 && held.get(threadId)?.holdForReplay;
      if (onlyReplay && !summarizes()) {
        held.delete(threadId);
        return 0;
      }
      const logWait = (wait: SummaryWait) => {
        if (options?.onWait) options.onWait(wait);
        else console.info(`[summary-wait] ${JSON.stringify(wait)}`);
      };
      const grace = options?.grace ? planSummaryGrace(options.grace) : null;
      // The engine compacts its own session, so the build lands under this turn instead.
      if (grace?.safe && (options?.grace?.grace.nativeAt || current || queued >= 0)) {
        thread.grace = true;
        logWait({ threadId, sendId: options?.sendId, mode: "skipped", waitedMs: 0 });
        return 0;
      }
      const started = Date.now();
      const reason = grace && !grace.safe ? grace.reason : "ordinary-compaction";
      if (queued >= 0) queue.splice(queued, 1);
      delete thread.grace;
      if (!instance.generateText || instance.textTimeoutMs === undefined || (!onlyReplay && !summarizes())) {
        current?.controller.abort();
        held.delete(threadId);
        logWait({ threadId, sendId: options?.sendId, mode: "waited", waitedMs: 0, reason });
        return 0;
      }
      let waited = 0;
      if (current) {
        const cap = setTimeout(() => current.controller.abort(), capMs);
        await current.done.finally(() => clearTimeout(cap));
        waited = Date.now() - started;
      }
      const built = threads.get(threadId) === thread && held.get(threadId);
      if (built) {
        held.delete(threadId);
        place(built, false);
      }
      logWait({ threadId, sendId: options?.sendId, mode: "waited", waitedMs: waited, reason });
      return waited;
    },
    async idle() {
      while (active) await active.done;
    },
    dispose() {
      disposed = true;
      unsubscribe?.();
      queue.length = 0;
      for (const threadId of threads.keys()) forgetBuild(threadId);
    },
  };
}
