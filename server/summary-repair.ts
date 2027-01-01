import { isDeepStrictEqual } from "node:util";
import type { ProviderInstance } from "./contracts.ts";
import {
  repairModelContext,
  repairTarget,
  repairWindow,
  type SummaryCallRecord,
  type SummaryCallResult,
} from "./context-compaction.ts";
import type { Message, Store } from "./store.ts";
import type { ContextCompactionV1 } from "../shared/context-compaction.ts";

const MAX_REPAIR_RUNS = 3;
const REPAIR_BACKOFF_MS = [10 * 60_000, 60 * 60_000];
const MAX_REPAIR_BATCHES = 4;
const REPAIR_CALL_TIMEOUT_MS = 240_000;
const REPAIR_RUN_TIMEOUT_MS = 8 * 60_000;
const BREAKER_TIMEOUTS = 3;
const BREAKER_PAUSE_MS = 30 * 60_000;

type RepairInstance = Pick<ProviderInstance, "driverKind" | "generateText" | "textModel" | "textTimeoutMs"> & { contextWindow: number };

export interface SummaryCallContext {
  botId: string;
  threadId: string;
  phase: "compact" | "repair" | "build";
  engine: string;
  model: string | null;
  run: number;
  deadlineMs: number | null;
}

/** One line per summarizer attempt; never prompt, output or error text. */
export function logSummaryCall(context: SummaryCallContext, record: SummaryCallRecord): void {
  const line = `[summary] ${JSON.stringify({
    botId: context.botId,
    threadId: context.threadId,
    phase: context.phase,
    engine: context.engine,
    model: context.model,
    run: context.run,
    batch: record.batch,
    batches: record.batches,
    attempt: record.attempt,
    inTokens: record.inTokens,
    outBudget: record.outBudget,
    outTokens: record.outTokens,
    deadlineMs: context.deadlineMs,
    elapsedMs: record.elapsedMs,
    result: record.result,
  })}`;
  if (record.result === "ok") console.info(line);
  else console.warn(line);
}

export interface SummaryRepairDeps {
  excludeIds?(botId: string, threadId: string): ReadonlySet<string>;
  store: Pick<Store, "activePath" | "messagesFor" | "appendCompaction">;
  instanceFor(botId: string, threadId: string): Promise<RepairInstance | null | undefined>;
  busy(botId: string, threadId: string): boolean;
  taskRecordText(threadId: string, contextWindow: number): string;
  /** A repair landed or gave up, so a build can use the latest summary. */
  onResolved?(botId: string, threadId: string): void;
  userName(): string;
}

export interface SummaryRepair {
  forgetThread(threadId: string): void;
  forgetBot(botId: string): void;
  /** Call when a 1:1 turn settles; a clean chain returns without a provider call. */
  onSettled(botId: string, threadId: string): void;
  /** No repair will replace this chain's fallback: it was too large, or its last run ended without one. */
  gaveUp(messages: Message[]): boolean;
  /** Resolves once the queue is empty. */
  idle(): Promise<void>;
  dispose(): void;
}

interface ActiveRun {
  botId: string;
  threadId: string;
  done: Promise<void>;
  controller: AbortController;
}

export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error("summary call aborted"));
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Rebuilds fallback summaries after a turn settles, one at a time app-wide. State is in memory only. */
export function createSummaryRepair(deps: SummaryRepairDeps): SummaryRepair {
  // Exhausting the fallback itself lets normal summaries build on it.
  // Failure on one longer branch must not exhaust its siblings.
  const budgetKey = (found: NonNullable<ReturnType<typeof repairTarget>>) => {
    const root = JSON.stringify([found.fallback.messageId, found.fallback.messageId]);
    return budgets.get(root)?.givenUp ? root : JSON.stringify([found.fallback.messageId, found.target.messageId]);
  };
  const budgets = new Map<string, { botId: string; threadId: string; runs: number; nextAt: number; givenUp?: boolean; tooLargeFor?: number }>();
  type Repair = { botId: string; targetId: string; spanKey: string; compaction: ContextCompactionV1; excluded: ReadonlySet<string>; covered: Message[]; taskRecordText: string; contextWindow: number };
  const held = new Map<string, Repair>();
  // A run in flight or held can still land, so only a finished last run or a too-large span ends a target.
  const giveUp = (botId: string, threadId: string, spanKey: string) => {
    budgets.get(spanKey)!.givenUp = true;
    deps.onResolved?.(botId, threadId);
  };
  const lastRun = (spanKey: string) => (budgets.get(spanKey)?.runs ?? 0) >= MAX_REPAIR_RUNS;
  const queue: Array<{ botId: string; threadId: string }> = [];
  let active: ActiveRun | null = null;
  let timeouts = 0;
  let pausedUntil = 0;
  let disposed = false;

  const forget = (matches: (botId: string, threadId: string) => boolean) => {
    for (const [id, budget] of budgets) if (matches(budget.botId, budget.threadId)) budgets.delete(id);
    for (const [threadId, repair] of held) if (matches(repair.botId, threadId)) held.delete(threadId);
    for (let i = queue.length - 1; i >= 0; i--) {
      if (matches(queue[i]!.botId, queue[i]!.threadId)) queue.splice(i, 1);
    }
    if (active && matches(active.botId, active.threadId)) active.controller.abort();
  };

  const eligible = (spanKey: string) => {
    const now = Date.now();
    const budget = budgets.get(spanKey);
    return now >= pausedUntil && (!budget || (budget.runs < MAX_REPAIR_RUNS && now >= budget.nextAt));
  };

  const land = (threadId: string, repair: Repair): boolean => {
    const { botId, targetId, spanKey, compaction, excluded } = repair;
    if (deps.busy(botId, threadId)) {
      held.set(threadId, repair);
      return true;
    }
    held.delete(threadId);
    const path = deps.store.activePath(threadId);
    if (repairTarget(path)?.target.messageId !== targetId || repair.covered.some((row, i) => row !== path[i] && !isDeepStrictEqual(row, path[i])) ||
      deps.taskRecordText(threadId, repair.contextWindow) !== repair.taskRecordText) {
      // Off the active branch now; with no run left, coming back must not find it reserved forever.
      if (lastRun(spanKey)) giveUp(botId, threadId, spanKey);
      return false;
    }
    // A note accepted during generation would disappear behind the new boundary.
    if (excluded.size) {
      const pending = deps.excludeIds?.(botId, threadId);
      for (const id of excluded) {
        if (pending?.has(id)) continue;
        if (lastRun(spanKey)) giveUp(botId, threadId, spanKey);
        return false;
      }
    }
    deps.store.appendCompaction(threadId, compaction);
    budgets.delete(spanKey);
    deps.onResolved?.(botId, threadId);
    return true;
  };

  const run = async ({ botId, threadId, controller }: ActiveRun) => {
    const instance = await abortable(deps.instanceFor(botId, threadId), controller.signal);
    if (controller.signal.aborted || !instance?.generateText) return;
    const messages = deps.store.activePath(threadId);
    const found = repairTarget(messages);
    if (!found || !eligible(budgetKey(found))) return;
    const spanKey = budgetKey(found);
    const contextWindow = repairWindow(found, instance.contextWindow);
    if (contextWindow <= (budgets.get(spanKey)?.tooLargeFor ?? 0)) return;
    const runNumber = (budgets.get(spanKey)?.runs ?? 0) + 1;
    const budget = { botId, threadId, runs: runNumber, nextAt: Number.POSITIVE_INFINITY };
    budgets.set(spanKey, budget);
    let wallClock = false;
    const timer = setTimeout(() => {
      wallClock = true;
      controller.abort();
    }, REPAIR_RUN_TIMEOUT_MS);
    const context: SummaryCallContext = {
      botId,
      threadId,
      phase: "repair",
      engine: instance.driverKind,
      model: instance.textModel ?? null,
      run: runNumber,
      deadlineMs: instance.textTimeoutMs === undefined ? null : REPAIR_CALL_TIMEOUT_MS,
    };
    const excluded = new Set(deps.excludeIds?.(botId, threadId));
    const covered = messages.slice(0, found.target.coveredIndex + 1);
    const taskRecordText = deps.taskRecordText(threadId, contextWindow);
    const result = await repairModelContext({
      messages,
      target: found,
      contextWindow,
      excludeIds: excluded,
      taskRecordText,
      userName: deps.userName(),
      referenceMessages: deps.store.messagesFor(threadId),
      maxBatches: MAX_REPAIR_BATCHES,
      signal: controller.signal,
      summarize: (prompt) =>
        abortable(instance.generateText!(prompt, { timeoutMs: REPAIR_CALL_TIMEOUT_MS, signal: controller.signal }), controller.signal),
      onSummaryCall: (record) => logSummaryCall(context, record),
    }).finally(() => clearTimeout(timer));
    if (budgets.get(spanKey) !== budget) return;
    if (result.status === "too-large") {
      budgets.set(spanKey, { botId, threadId, runs: runNumber - 1, nextAt: 0, tooLargeFor: contextWindow });
      console.warn(`[summary-repair] skipped too-large ${JSON.stringify({ botId, threadId, batches: result.batches })}`);
      giveUp(botId, threadId, spanKey);
      return;
    }
    const end = Date.now();
    if (runNumber < MAX_REPAIR_RUNS) budget.nextAt = end + REPAIR_BACKOFF_MS[runNumber - 1]!;
    const outcome: SummaryCallResult = result.status === "ready" ? "ok" : wallClock ? "timeout" : result.result;
    timeouts = outcome === "timeout" ? timeouts + 1 : 0;
    if (timeouts >= BREAKER_TIMEOUTS) {
      timeouts = 0;
      pausedUntil = end + BREAKER_PAUSE_MS;
    }
    if (result.status === "ready") land(threadId, { botId, targetId: found.target.messageId, spanKey, compaction: result.compaction, excluded, covered, taskRecordText, contextWindow });
    else if (lastRun(spanKey)) giveUp(botId, threadId, spanKey);
  };

  const pump = () => {
    if (active || disposed) return;
    const next = queue.shift();
    if (!next) return;
    const current: ActiveRun = { ...next, done: Promise.resolve(), controller: new AbortController() };
    active = current;
    current.done = run(current)
      .catch((error) => {
        console.warn(`[summary-repair] run failed (${error instanceof Error ? error.name : "error"})`);
      })
      .finally(() => {
        active = null;
        pump();
      });
  };

  return {
    forgetThread: (threadId) => forget((_, id) => id === threadId),
    forgetBot: (botId) => forget((id) => id === botId),
    onSettled(botId, threadId) {
      if (disposed) return;
      const pending = held.get(threadId);
      if (pending && land(threadId, pending)) return;
      const found = repairTarget(deps.store.activePath(threadId));
      if (!found || !eligible(budgetKey(found))) return;
      if (active?.threadId === threadId || queue.some((item) => item.threadId === threadId)) return;
      queue.push({ botId, threadId });
      pump();
    },
    gaveUp(messages) {
      const found = repairTarget(messages);
      return found !== null && budgets.get(budgetKey(found))?.givenUp === true;
    },
    async idle() {
      while (active) await active.done;
    },
    dispose() {
      disposed = true;
      forget(() => true);
    },
  };
}
