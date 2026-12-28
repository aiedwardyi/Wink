import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { applicableCompaction, buildCompaction, nativeCycleMoved, planCompaction, planCompactionInPieces, planSummaryGrace, repairTarget, replayUnits, summarizesOnEstimate, type CompactionNeeded, type NativePromptSize } from "./context-compaction.ts";
import type { ProviderInstance } from "./contracts.ts";
import type { Message, Store } from "./store.ts";
import { abortable, logSummaryCall, type SummaryCallContext, type SummaryRepair } from "./summary-repair.ts";
import { finish, inPieces, SUMMARY_BATCH_ROWS } from "./context-steps.ts";
import type { NativePrompt } from "./turn-context.ts";
import { withoutTypedValues } from "./typed-values.ts";
import { goalsOf } from "./workspace.ts";
import type { ContextCompactionV1 } from "../shared/context-compaction.ts";

const MAX_BUILD_RUNS = 2;
const BUILD_RETRY_MS = 10 * 60_000;
const BUILD_CALL_TIMEOUT_MS = 240_000;
const BUILD_RUN_TIMEOUT_MS = 8 * 60_000;
// The engine's own compaction runs slower beside a build call, and a native engine never reads the row back.
const NATIVE_QUIET_MS = 2_000;
// Back-to-back turns are never quiet, so a build parked this long runs at the next settle.
const NATIVE_MAX_WAIT_MS = 30_000;
const digest = (value: Message[] | string[] | ContextCompactionV1 | null) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Native replay refreshes the previous row's typed values, which the build derives from the messages again.
const previousKey = (value: ContextCompactionV1 | null, replay?: boolean) =>
  digest(value && replay ? { ...value, summary: withoutTypedValues(value.summary) } : value);
const prefixKey = (messages: Message[], previousId?: string | null) => digest(messages.map((message) =>
  message.kind === "screen" ? { ...message, png: undefined } : message.id === previousId ? { ...message, compaction: undefined } : message));

interface PathKey {
  path?: WeakRef<Message[]>;
  blocks: string[];
}

function* pathKeySteps(path: Message[], from: number, end: number, previousId: string | null, whole?: PathKey): Generator<void, PathKey> {
  const blocks = whole?.blocks.slice(0, Math.floor((end - from) / SUMMARY_BATCH_ROWS)) ?? [];
  for (let at = from + blocks.length * SUMMARY_BATCH_ROWS; at < end; at += SUMMARY_BATCH_ROWS) {
    const next = Math.min(at + SUMMARY_BATCH_ROWS, end);
    blocks.push(prefixKey(path.slice(at, next), previousId));
    if (next < end) yield;
  }
  return { path: Object.isFrozen(path) ? new WeakRef(path) : undefined, blocks };
}

function pathMatches(path: Message[], from: number, end: number, previousId: string | null, key: PathKey): boolean {
  if (path.length < end) return false;
  const source = key.path?.deref();
  if (source === path) return true;
  for (let at = from, i = 0; at < end; at += SUMMARY_BATCH_ROWS, i++) {
    const next = Math.min(at + SUMMARY_BATCH_ROWS, end);
    // A store write replaces rows. Appends keep the earlier blocks intact.
    let row = at;
    if (source) while (row < next && path[row] === source[row]) row++;
    if (row < next && prefixKey(path.slice(at, next), previousId) !== key.blocks[i]) return false;
  }
  return true;
}

interface CoveredQuotes {
  indices: number[];
  excluded: Set<string>;
  value: string;
}

// The quoted text can change on another branch without changing the covered path.
function coveredQuotes(plan: CompactionNeeded, messages: Message[], excludeIds?: ReadonlySet<string>, maxIndex?: number): CoveredQuotes | undefined {
  const indices: number[] = [];
  const excluded = new Set<string>();
  const lines: string[] = [];
  for (const unit of plan.old) {
    if (maxIndex !== undefined && unit.pathIndex > maxIndex) continue;
    const row = messages[unit.pathIndex]!;
    if (row.kind !== "text" || !row.replyToId) continue;
    indices.push(unit.pathIndex);
    if (excludeIds?.has(row.replyToId)) excluded.add(row.replyToId);
    lines.push(unit.text);
  }
  return indices.length ? { indices, excluded, value: digest(lines) } : undefined;
}

type SendInstance = Pick<ProviderInstance, "generateText" | "textTimeoutMs"> & Partial<Pick<ProviderInstance, "driverKind">>;
type BuildInstance = Pick<ProviderInstance, "driverKind" | "generateText" | "textModel" | "textTimeoutMs">;

/** What the next send would hand prepareModelContext for this path. */
interface SendInputs {
  instance: BuildInstance;
  instanceId?: string;
  generation?: number;
  model?: string;
  contextWindow: number;
  taskRecordText: string;
  excludeIds?: ReadonlySet<string>;
  reserveTokens?: number;
  holdForReplay?: boolean;
  nativeAt?: number | null;
  /** the live session a job's captured prompt must still belong to */
  cursor?: unknown;
  current?(): boolean;
}

// A cursor selects the live prompt, but a fresh replay always uses the estimate.
const replaySettings = ({ instance, cursor: _cursor, ...settings }: SendInputs) => ({
  ...settings, driverKind: instance.driverKind, textModel: instance.textModel, excludeIds: new Set(settings.excludeIds),
});

export interface SummaryBuildDeps {
  store: Pick<Store, "activePath" | "activeLeaf" | "messagesFor" | "appendCompaction" | "taskByThread"> & Partial<Pick<Store, "onChange">>;
  sendInputs(botId: string, threadId: string, messages: Message[]): Promise<SendInputs | null | undefined>;
  busy(botId: string, threadId: string): boolean;
  repair?: Pick<SummaryRepair, "gaveUp" | "forgetThread" | "forgetBot">;
  userName(): string;
}

type SummarySend = Parameters<typeof planSummaryGrace>[0] & {
  replayInputs?(): Parameters<typeof planCompaction>[0] & { botId: string; generation?: number; model: string; taskRecordText: string; current?(): boolean };
};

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
    instance: SendInstance,
    capMs: number,
    summarizes: () => boolean,
    options?: { sendId?: string; grace?: SummarySend; onWait?: (wait: SummaryWait) => void },
  ): Promise<number>;
  /** Resolves once no build is running; a parked one stays queued. */
  idle(): Promise<void>;
  dispose(): void;
}

interface BuildSource {
  botId: string;
  threadId: string;
  leafId: string;
  leafIndex: number;
  previousId: string | null;
  previousValue: string;
  prefix: PathKey;
  quotes?: CoveredQuotes;
  coveredIndex: number;
  trigger?: { index: number; id: string };
  holdForReplay?: boolean;
  nativeLast?: number;
}

interface Built extends BuildSource {
  compaction: ContextCompactionV1;
}

/** The settled turn determines the summary even if the call runs later. */
interface PlannedBuild {
  instance: BuildInstance;
  taskRecordText: string;
  plan: CompactionNeeded;
  excludeIds?: ReadonlySet<string>;
  quotes?: CoveredQuotes;
  holdForReplay?: boolean;
  nativeLast?: number;
}

interface ReplayJob {
  replay: Built;
  tailKey: PathKey;
  instanceId?: string;
  nativeAt: number;
  nativeLast?: number;
}

type Ready = PlannedBuild | ReplayJob;

interface BuildJob {
  botId: string;
  threadId: string;
  afterRepair: boolean;
  messages: Message[];
  leafId: string;
  /** read with `messages`: a queued job can outlast the engine's compaction, and a later size would cancel it */
  settledPrompt: NativePrompt | undefined;
  /** A native build waiting for a chat with no turn. */
  ready?: Ready;
  parked?: boolean;
  parkedAt?: number;
  restTimer?: ReturnType<typeof setTimeout>;
}

interface ActiveRun {
  threadId: string;
  thread: ThreadBuild;
  canShare?: (instance: Pick<ProviderInstance, "generateText">, send?: SummarySend) => boolean;
  done: Promise<void>;
  controller: AbortController;
  partial?: Built;
  onProgress?: () => void;
  discard?: boolean;
  settled?: boolean;
}

interface ThreadBuild {
  botId: string;
  budgets?: Map<string, { runs: number; nextAt: number }>;
  timers?: Set<ReturnType<typeof setTimeout>>;
  nativeBuiltAt?: number;
  grace?: boolean;
}

/** The deadline the send's inline summary call gets. */
export function inlineDeadlineMs(instance: Pick<ProviderInstance, "textTimeoutMs">, _waitedMs = 0): number | null {
  return instance.textTimeoutMs ?? null;
}

/** The send's inline summarizer: a fresh call with the engine's own timeout whenever a build did not cover the send. */
export function inlineSummarizer(
  instance: SendInstance,
  _waitedMs = 0,
  ownsSend?: () => boolean,
): ((prompt: string) => Promise<string>) | undefined {
  // Codex can require many batches; keep the last good summary and build after the turn settles.
  if (!instance.generateText || instance.driverKind === "codex") return undefined;
  return async (prompt) => {
    if (ownsSend?.() === false) throw new Error("summary call aborted");
    const answer = await instance.generateText!(prompt);
    if (ownsSend?.() === false) throw new Error("summary call aborted");
    return answer;
  };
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

  const activeFor = (threadId: string) =>
    active?.threadId === threadId && !active.discard && active.thread === threads.get(threadId) ? active : null;

  const forgetBuild = (threadId: string) => {
    for (const timer of threads.get(threadId)?.timers ?? []) clearTimeout(timer);
    threads.delete(threadId);
    held.delete(threadId);
    afterRepairs.delete(threadId);
    const queued = queue.findIndex((job) => job.threadId === threadId);
    if (queued >= 0) queue.splice(queued, 1);
    if (active?.threadId === threadId) {
      active.discard = true;
      active.controller.abort();
    }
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

  const eligible = (threadId: string, leafId: string | null): leafId is string => {
    if (!leafId) return false;
    const budget = threads.get(threadId)?.budgets?.get(leafId);
    return !budget || (budget.runs < MAX_BUILD_RUNS && Date.now() >= budget.nextAt);
  };

  const drop = (built: BuildSource, reason: string) => {
    console.info(`[summary-build] dropped ${JSON.stringify({ botId: built.botId, threadId: built.threadId, reason })}`);
  };

  const onTrigger = (built: BuildSource, path: Message[]) => !built.trigger || path[built.trigger.index]?.id === built.trigger.id;

  const quotesMatch = (threadId: string, path: Message[], quotes?: CoveredQuotes) => {
    if (!quotes) return true;
    const rows = quotes.indices.map(index => path[index]!);
    const units = replayUnits(rows, quotes.excluded, deps.userName(), deps.store.messagesFor(threadId), false, 0);
    return digest(units.map(unit => unit.text)) === quotes.value;
  };

  // Waiting and grace sends append past the captured leaf without changing its prefix.
  const matches = (built: BuildSource, path: Message[], unmoved: boolean): boolean => {
    const leafHolds = unmoved && !threads.get(built.threadId)?.grace ? deps.store.activeLeaf(built.threadId) === built.leafId : path[built.leafIndex]?.id === built.leafId;
    if (!leafHolds || !onTrigger(built, path)) {
      drop(built, "leaf-moved");
      return false;
    }
    const previous = applicableCompaction(path);
    if ((previous?.messageId ?? null) !== built.previousId || previousKey(previous && !("unsupported" in previous) ? previous.value : null, built.holdForReplay) !== built.previousValue) {
      drop(built, "compaction-changed");
      return false;
    }
    if (!pathMatches(path, 0, built.coveredIndex + 1, built.previousId, built.prefix) ||
      !quotesMatch(built.threadId, path, built.quotes)) {
      drop(built, "prefix-changed");
      return false;
    }
    return true;
  };

  const place = (built: Built, unmoved: boolean, compaction = built.compaction, nativeLast = built.nativeLast): boolean => {
    if (!matches(built, deps.store.activePath(built.threadId), unmoved)) return false;
    const thread = threads.get(built.threadId)!;
    delete thread.grace;
    deps.store.appendCompaction(built.threadId, compaction);
    if (held.get(built.threadId) === built) held.delete(built.threadId);
    if (nativeLast !== undefined) thread.nativeBuiltAt = nativeLast;
    return true;
  };

  const land = (built: Built, hold = false): boolean => {
    // The engine compacts at the start of its next turn, so a held row would land after that.
    if (built.nativeLast !== undefined) return place(built, false);
    // Only the send knows whether its full request fits the live Codex session.
    if (hold || built.holdForReplay || deps.busy(built.botId, built.threadId)) {
      held.set(built.threadId, built);
      return true;
    }
    held.delete(built.threadId);
    return place(built, true);
  };

  const discardReplay = (threadId: string, replacing = false) => {
    held.delete(threadId);
    if (!replacing) delete threads.get(threadId)!.grace;
  };

  const later = (threadId: string, ms: number, then: () => void) => {
    const timers = threads.get(threadId)!.timers ??= new Set();
    const timer = setTimeout(() => {
      timers.delete(timer);
      then();
    }, ms);
    timer.unref?.();
    timers.add(timer);
    return timer;
  };

  const retryLater = (botId: string, threadId: string) => later(threadId, BUILD_RETRY_MS, () => enqueue(botId, threadId));

  const cancelRest = (job: BuildJob) => {
    if (!job.restTimer) return;
    clearTimeout(job.restTimer);
    threads.get(job.threadId)?.timers?.delete(job.restTimer);
    delete job.restTimer;
  };

  const unpark = (job: BuildJob) => {
    cancelRest(job);
    job.parked = false;
    pump();
  };

  const rest = (job: BuildJob) => {
    cancelRest(job);
    job.restTimer = later(job.threadId, NATIVE_QUIET_MS, () => unpark(job));
  };

  const park = (job: BuildJob) => {
    job.parked = true;
    job.parkedAt ??= Date.now();
    queue.push(job);
    // busy is bot-wide and only this chat's own turn settles it, so a parked build keeps looking
    rest(job);
  };

  const replayPath = (messages: Message[], replay: Built): Message[] => [
    ...messages, { id: "pending", at: 0, role: "bot", kind: "compaction", compaction: replay.compaction },
  ];

  const prepare = async ({ botId, threadId, messages, leafId, settledPrompt, afterRepair }: BuildJob, controller: AbortController): Promise<Ready | null> => {
    if (deps.busy(botId, threadId) && !threads.get(threadId)?.grace) {
      if (afterRepair) afterRepairs.set(threadId, botId);
      return null;
    }
    // a build would chain from the fallback and void its repair
    if (!eligible(threadId, leafId) || (repairTarget(messages) && !deps.repair?.gaveUp(messages))) return null;
    const pending = held.get(threadId);
    const lookup = deps.sendInputs(botId, threadId, messages);
    const inputs = await (pending?.holdForReplay ? abortable(lookup, controller.signal) : lookup);
    const stale = () => disposed || controller.signal.aborted || held.get(threadId) !== pending;
    if (stale() || !inputs?.instance.generateText) return null;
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
    const initial = pending?.holdForReplay && !inputs.holdForReplay ? await planCompactionInPieces(planning, controller.signal) : undefined;
    if (stale()) return null;
    if (pending?.holdForReplay) {
      if (!deps.store.taskByThread(botId, threadId)) {
        discardReplay(threadId);
        return null;
      }
      if (!onTrigger(pending, deps.store.activePath(threadId))) {
        delete threads.get(threadId)!.grace;
        return null;
      }
      if ((!initial || summarizesOnEstimate(initial)) && matches(pending, messages, false)) {
        if (initial?.needed && inputs.nativeAt) {
          if (inputs.cursor === undefined) {
            const replay = await planCompactionInPieces({ ...planning, messages: replayPath(messages, pending) }, controller.signal);
            if (stale() || !replay.needed) return null;
          }
          const tailKey = await inPieces(pathKeySteps(messages, pending.coveredIndex + 1, messages.length, pending.previousId), controller.signal);
          if (stale()) return null;
          return { replay: pending, tailKey, instanceId: inputs.instanceId, nativeAt: inputs.nativeAt, nativeLast: nativePrompt?.last };
        }
        const replay = await planCompactionInPieces({ ...planning, messages: replayPath(messages, pending) }, controller.signal);
        if (stale() || (!replay.needed && replay.status === "fits")) return null;
      }
    }
    const plan = initial ?? await planCompactionInPieces(planning, controller.signal);
    if (stale()) return null;
    if (pending?.holdForReplay) discardReplay(threadId, plan.needed);
    return plan.needed ? {
      instance: inputs.instance, taskRecordText: inputs.taskRecordText, plan,
      excludeIds: inputs.excludeIds,
      quotes: coveredQuotes(plan, messages, inputs.excludeIds),
      nativeLast: nativePrompt?.last, holdForReplay: inputs.holdForReplay,
    } : null;
  };

  const generate = async (
    job: BuildJob,
    current: ActiveRun,
    work: PlannedBuild,
    messages: Message[],
    tail?: { replay: Built; valid(): boolean; current(): Promise<boolean> },
    onBatch?: (compaction: ContextCompactionV1, coveredIndex: number) => void,
  ) => {
    const { botId, threadId, leafId } = job;
    const { thread, controller } = current;
    const { instance, plan } = work;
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
      taskRecordText: work.taskRecordText,
      previousCompactionId: tail?.replay.previousId,
      goals: () => goalsOf(botId),
      signal: controller.signal,
      summarize: async (prompt) => {
        if (tail && !tail.valid()) {
          current.discard = true;
          controller.abort();
        }
        controller.signal.throwIfAborted();
        const text = await abortable(instance.generateText!(prompt, { timeoutMs: BUILD_CALL_TIMEOUT_MS, signal: controller.signal }), controller.signal);
        if (tail && !(await tail.current())) {
          current.discard = true;
          controller.abort();
        }
        controller.signal.throwIfAborted();
        return text;
      },
      onSummaryCall: (record) => logSummaryCall(context, record),
      onBatch,
    }).finally(() => clearTimeout(timer));
    if (threads.get(threadId) !== thread) return;
    if (result.status === "ready") return result.compaction;
    if (tail) return;
    delete thread.grace;
    if (current.settled || current.discard) return;
    if (runNumber >= MAX_BUILD_RUNS) return;
    budgets.set(leafId, { runs: runNumber, nextAt: Date.now() + BUILD_RETRY_MS });
    retryLater(botId, threadId);
  };

  const runReplay = async (job: BuildJob, current: ActiveRun, ready: ReplayJob) => {
    const { botId, threadId, settledPrompt } = job;
    const { replay } = ready;
    if (!replay.trigger || replay.trigger.id !== job.leafId) return;
    const end = replay.trigger.index + 1;
    let checked: Message[] | undefined;
    const valid = () => {
      if (current.controller.signal.aborted || activeFor(threadId) !== current || held.get(threadId) !== replay) return false;
      if (!deps.store.taskByThread(botId, threadId)) {
        discardReplay(threadId);
        return false;
      }
      const path = deps.store.activePath(threadId);
      if (path === checked && quotesMatch(threadId, path, replay.quotes)) return true;
      // A temporary branch switch retires the job, but the original branch can still use the prefix.
      if (!onTrigger(replay, path)) return false;
      if (!matches(replay, path, false)) {
        discardReplay(threadId);
        return false;
      }
      if (!pathMatches(path, replay.coveredIndex + 1, end, replay.previousId, ready.tailKey)) return false;
      if (Object.isFrozen(path)) checked = path;
      return true;
    };
    if (!valid()) return;
    if (deps.busy(botId, threadId)) return park(job);
    const messages = deps.store.activePath(threadId).slice(0, end);
    const inputs = await abortable(deps.sendInputs(botId, threadId, messages), current.controller.signal);
    if (!valid() || !inputs?.instance.generateText || !inputs.nativeAt || inputs.holdForReplay ||
      inputs.instanceId !== ready.instanceId || inputs.current?.() === false) return;
    if (deps.busy(botId, threadId)) return park(job);
    const nativeLast = () => {
      const task = deps.store.taskByThread(botId, threadId);
      const cursor = inputs.instanceId ? task?.resumeCursors[inputs.instanceId] : inputs.cursor;
      return cursor !== undefined && cursor === settledPrompt?.cursor && task?.nativePrompt?.cursor === cursor &&
        task.nativePrompt.last === ready.nativeLast ? ready.nativeLast : undefined;
    };
    // Plan the same replay a fresh send would see after placing the validated prefix.
    const planning = { ...inputs, userName: deps.userName(), referenceMessages: deps.store.messagesFor(threadId) };
    if (inputs.nativeAt !== ready.nativeAt) {
      const original = await planCompactionInPieces({ ...planning, messages }, current.controller.signal);
      if (!valid() || inputs.current?.() === false) return;
      if (!original.needed) {
        discardReplay(threadId);
        return;
      }
    }
    const plan = await planCompactionInPieces({ ...planning, messages: replayPath(messages, replay) }, current.controller.signal);
    if (!valid() || inputs.current?.() === false) return;
    if ((!plan.needed && plan.status !== "fits") || plan.previous?.pathIndex !== messages.length) return;
    if (!plan.needed) {
      place(replay, false, replay.compaction, nativeLast());
      return;
    }
    if (plan.coveredThrough.id === replay.compaction.coveredThroughId) return;
    const quotes = coveredQuotes(plan, messages, inputs.excludeIds);
    const settings = inputs.current ? undefined : replaySettings(inputs);
    const waiting: Array<() => boolean> = [];
    const samePlan = (fresh: Parameters<typeof planCompaction>[0]) => {
      const candidate = planCompaction({ ...fresh, messages: replayPath(fresh.messages, replay) });
      // An excluded request or a display row shifts only the pending row's index.
      return candidate.needed && candidate.previous?.pathIndex === fresh.messages.length &&
        isDeepStrictEqual({ ...candidate, previous: plan.previous }, plan);
    };
    let plannedPath = checked;
    const unchanged = () => {
      if (!valid() || deps.userName() !== planning.userName || inputs.current?.() === false) return false;
      if (!quotesMatch(threadId, messages, quotes)) return false;
      if (waiting.length) return waiting.every(check => check());
      // An edit off the active branch can change a quote in the captured tail.
      if (checked && checked === plannedPath) return true;
      plannedPath = checked;
      return samePlan({ ...planning, messages, referenceMessages: deps.store.messagesFor(threadId) });
    };
    current.canShare = (instance, send) => {
      if (!valid() || instance.generateText !== inputs.instance.generateText || inputs.current?.() === false) return false;
      if (!send) return true;
      if (send.grace.nativeAt !== inputs.nativeAt || inputs.instanceId !== send.grace.native?.instanceId) return false;
      const next = send.plan;
      if (!next.needed && next.status !== "fits") return false;
      if (next.budgetTokens !== plan.budgetTokens || (next.previous?.messageId ?? null) !== replay.previousId) return false;
      // A forced send uses the estimate after the prefix, even when the live prompt cut elsewhere.
      const read = send.replayInputs;
      if (!read || send.taskRecordText !== inputs.taskRecordText) return false;
      let cached: (() => boolean) | undefined;
      let excluded: Set<string> | undefined;
      const equivalent = () => {
        if (cached?.()) return true;
        const fresh = read();
        if (fresh.botId !== botId || fresh.generation !== inputs.generation || fresh.model !== inputs.model ||
          fresh.contextWindow !== inputs.contextWindow || fresh.taskRecordText !== inputs.taskRecordText ||
          fresh.nativeAt !== inputs.nativeAt || fresh.reserveTokens !== inputs.reserveTokens ||
          (excluded && !isDeepStrictEqual(fresh.excludeIds, excluded)) || !samePlan(fresh)) return false;
        excluded ??= new Set(fresh.excludeIds);
        cached = fresh.current;
        return true;
      };
      if (!equivalent()) return false;
      waiting.push(equivalent);
      return true;
    };
    const work = { instance: inputs.instance, taskRecordText: inputs.taskRecordText, plan };
    const compaction = await generate(job, current, work, messages, {
      replay, valid: unchanged,
      current: async () => {
        if (settings) {
          if (!valid()) return false;
          const next = await abortable(deps.sendInputs(botId, threadId, messages), current.controller.signal);
          if (!next?.instance.generateText || !isDeepStrictEqual(replaySettings(next), settings)) return false;
        }
        return unchanged();
      },
    }, (partial) => {
      if (!unchanged()) return;
      current.partial = { ...replay, compaction: partial, nativeLast: undefined };
      current.onProgress?.();
    });
    // A failed tail still leaves a usable prefix for the next live turn.
    if (unchanged()) place(replay, false, compaction ?? current.partial?.compaction ?? replay.compaction, compaction && nativeLast());
    else if (!compaction && current.partial && !current.discard && current.settled && held.get(threadId) === replay) held.set(threadId, current.partial);
  };

  const run = async (job: BuildJob, current: ActiveRun) => {
    const { botId, threadId, messages, leafId } = job;
    const ready = job.ready ?? await prepare(job, current.controller);
    if (!ready || current.controller.signal.aborted) return;
    if (!job.ready && ("replay" in ready || ready.nativeLast !== undefined)) {
      job.ready = ready;
      if ("replay" in ready) job.messages = [];
      return park(job);
    }
    if ("replay" in ready) return runReplay(job, current, ready);
    if (job.ready && !deps.store.taskByThread(botId, threadId)) return;
    if (job.ready && deps.busy(botId, threadId)) return park(job);
    const { plan, holdForReplay, nativeLast } = ready;
    const coveredIndex = messages.findIndex((message) => message.id === plan.coveredThrough.id);
    const previousId = plan.previous?.messageId ?? null;
    const source = {
      botId, threadId, leafId, leafIndex: messages.length - 1, holdForReplay, nativeLast, coveredIndex, previousId,
      prefix: await inPieces(pathKeySteps(messages, 0, coveredIndex + 1, previousId), current.controller.signal),
      quotes: ready.quotes,
      previousValue: previousKey(plan.previous?.value ?? null, holdForReplay),
    };
    if (current.controller.signal.aborted) return;
    if (job.ready && !matches(source, deps.store.activePath(threadId), false)) {
      delete current.thread.grace;
      return;
    }
    const compaction = await generate(job, current, ready, messages, undefined, (partial, partialCoveredIndex) => {
      current.partial = {
        ...source,
        coveredIndex: partialCoveredIndex,
        prefix: finish(pathKeySteps(messages, 0, partialCoveredIndex + 1, previousId, source.prefix)),
        quotes: coveredQuotes(plan, messages, ready.excludeIds, partialCoveredIndex),
        nativeLast: undefined,
        compaction: partial,
      };
      current.onProgress?.();
    });
    if (compaction && !current.controller.signal.aborted) land({ ...source, compaction }, current.settled);
    else if (current.partial && !current.discard && threads.get(threadId) === current.thread && !disposed) land(current.partial, current.settled);
  };

  const pump = () => {
    if (active || disposed) return;
    const at = queue.findIndex((job) => !job.parked);
    if (at < 0) return;
    const next = queue.splice(at, 1)[0]!;
    const current: ActiveRun = { threadId: next.threadId, thread: threads.get(next.threadId)!, done: Promise.resolve(), controller: new AbortController() };
    active = current;
    current.done = run(next, current)
      .catch((error) => {
        if (current.controller.signal.aborted) return;
        console.warn(`[summary-build] run failed (${error instanceof Error ? error.name : "error"})`);
      })
      .finally(() => {
        if (next.ready && "replay" in next.ready && !next.parked) delete current.thread.grace;
        active = null;
        const botId = afterRepairs.get(current.threadId);
        if (botId !== undefined) resumeBuilds(botId);
        pump();
      });
  };

  const inflight = (threadId: string) => Boolean(activeFor(threadId)) || queue.some((item) => item.threadId === threadId);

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
    const messages = deps.store.activePath(threadId);
    if (pending?.holdForReplay && onTrigger(pending, messages)) pending.trigger = { id: leafId, index: messages.length - 1 };
    queue.push({ botId, threadId, afterRepair, messages, leafId, settledPrompt: deps.store.taskByThread(botId, threadId)?.nativePrompt });
    pump();
  };

  const resumeBuilds = (botId: string) => {
    for (const [threadId, owner] of afterRepairs) {
      if (owner !== botId || activeFor(threadId) || deps.busy(botId, threadId)) continue;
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
      const current = activeFor(threadId);
      const thread = threads.get(threadId);
      if (!thread || (!current && queued < 0 && !held.has(threadId))) return 0;
      const pending = held.get(threadId);
      const onlyReplay = !current && queued < 0 && pending?.holdForReplay;
      if (onlyReplay && (!deps.store.taskByThread(pending.botId, threadId) || !onTrigger(pending, deps.store.activePath(threadId)) || !summarizes())) {
        discardReplay(threadId);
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
      if (queued >= 0) cancelRest(queue.splice(queued, 1)[0]!);
      delete thread.grace;
      const canWait = instance.generateText && instance.textTimeoutMs !== undefined;
      if ((!canWait && !pending?.holdForReplay) || (!onlyReplay && !summarizes())) {
        if (current) current.discard = true;
        current?.controller.abort();
        held.delete(threadId);
        logWait({ threadId, sendId: options?.sendId, mode: "waited", waitedMs: 0, reason });
        return 0;
      }
      let waited = 0;
      const incompatible = current && pending?.holdForReplay && (!canWait || !current.canShare?.(instance, options?.grace));
      if (current && incompatible) {
        current.discard = true;
        current.controller.abort();
      } else if (current && instance.driverKind === "codex") {
        current.settled = true;
        current.discard = true;
        if (current.partial) held.set(threadId, current.partial);
        current.controller.abort();
      } else if (current) {
        current.settled = true;
        let cap: ReturnType<typeof setTimeout> | undefined;
        const armCap = () => {
          clearTimeout(cap);
          cap = setTimeout(() => current.controller.abort(), capMs);
        };
        current.onProgress = armCap;
        armCap();
        await current.done.finally(() => {
          clearTimeout(cap);
          if (current.onProgress === armCap) current.onProgress = undefined;
        });
        waited = Date.now() - started;
      }
      const built = threads.get(threadId) === thread && held.get(threadId);
      if (built && (!built.holdForReplay || !pending || built === pending || built === current?.partial)) {
        if ((built.holdForReplay && !deps.store.taskByThread(built.botId, threadId)) || !place(built, false)) held.delete(threadId);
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
