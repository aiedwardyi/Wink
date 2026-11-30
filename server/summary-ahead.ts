import { applicableCompaction, buildCompaction, planCompaction, repairTarget } from "./context-compaction.ts";
import type { Message } from "./store.ts";
import type { SummaryBuildDeps } from "./summary-build.ts";
import { abortable, logSummaryCall } from "./summary-repair.ts";
import { goalsOf } from "./workspace.ts";

// A send this soon after the reply can catch base's build still running.
const FAST_SEND_MS = 90_000;
const AHEAD_CALL_TIMEOUT_MS = 240_000;

type Call = (prompt: string, signal: AbortSignal) => Promise<string>;

interface Early {
  previousId: string | null;
  coveredId: string;
  coveredIndex: number;
  controller: AbortController;
  /** each summary prompt and its model text, set once the early build is ready */
  texts?: Map<string, string>;
  answering?: boolean;
}

interface Pending {
  prompt: string;
  resolve: (text: string) => void;
  controller: AbortController;
}

export interface SummaryAhead {
  /** A send started on this thread. */
  sent(threadId: string): void;
  /** A turn settled: in a fast chat under its trigger, summarizes the cut the trigger will make, in memory only. */
  settled(botId: string, threadId: string): void;
  /** Wraps base's build calls so a waiting send can answer them. */
  summarizer(threadId: string, signal: AbortSignal, call: Call): (prompt: string) => Promise<string>;
  /** A send waits on base's running build: an early text answers its calls, byte-equal prompts only. */
  answer(threadId: string): void;
  dispose(): void;
}

export function createSummaryAhead(deps: SummaryBuildDeps): SummaryAhead {
  const early = new Map<string, Early>();
  const pending = new Map<string, Pending>();
  const settledAt = new Map<string, number>();
  const fast = new Set<string>();
  let running = false;
  let disposed = false;

  const drop = (threadId: string, reason: string) => {
    const item = early.get(threadId);
    if (!item) return;
    early.delete(threadId);
    item.controller.abort();
    console.info(`[summary-ahead] unused ${JSON.stringify({ threadId, reason })}`);
  };

  /** The early text for this prompt, or a logged drop on any difference. */
  const take = (threadId: string, prompt: string): string | undefined => {
    const text = early.get(threadId)?.texts?.get(prompt);
    if (text === undefined) drop(threadId, "request-differs");
    return text;
  };

  const start = async (botId: string, threadId: string, messages: Message[]) => {
    if (repairTarget(messages)) return;
    const inputs = await deps.sendInputs(botId, threadId, messages);
    // the engine compacts a native session itself
    if (disposed || !inputs?.instance.generateText || inputs.nativeAt) return;
    if (deps.store.activeLeaf(threadId) !== (messages.at(-1)?.id ?? null)) return;
    const planInput = {
      messages,
      contextWindow: inputs.contextWindow,
      excludeIds: inputs.excludeIds,
      reserveTokens: inputs.reserveTokens,
      userName: deps.userName(),
      referenceMessages: deps.store.messagesFor(threadId),
    };
    if (planCompaction(planInput).needed) return;
    const plan = planCompaction({ ...planInput, aim: true });
    if (!plan.needed) return;
    const { instance } = inputs;
    const item: Early = { previousId: plan.previous?.messageId ?? null, coveredId: plan.coveredThrough.id, coveredIndex: messages.indexOf(plan.coveredThrough), controller: new AbortController() };
    early.set(threadId, item);
    const texts = new Map<string, string>();
    const { signal } = item.controller;
    const result = await buildCompaction({
      plan,
      messages,
      taskRecordText: inputs.taskRecordText,
      goals: () => goalsOf(botId),
      signal,
      summarize: async (prompt) => {
        const text = await abortable(instance.generateText!(prompt, { timeoutMs: AHEAD_CALL_TIMEOUT_MS, signal }), signal);
        texts.set(prompt, text);
        return text;
      },
      onSummaryCall: (record) => logSummaryCall({
        botId, threadId, phase: "ahead", engine: instance.driverKind, model: instance.textModel ?? null, run: 1,
        deadlineMs: instance.textTimeoutMs === undefined ? null : AHEAD_CALL_TIMEOUT_MS,
      }, record),
    });
    if (early.get(threadId) !== item) return;
    if (result.status === "ready") item.texts = texts;
    else drop(threadId, "failed");
  };

  return {
    sent(threadId) {
      const at = settledAt.get(threadId);
      if (at !== undefined && Date.now() - at <= FAST_SEND_MS) fast.add(threadId);
      else fast.delete(threadId);
    },
    settled(botId, threadId) {
      if (disposed) return;
      settledAt.set(threadId, Date.now());
      const item = early.get(threadId);
      const path = deps.store.activePath(threadId);
      const previousId = applicableCompaction(path)?.messageId ?? null;
      if (item && item.previousId !== previousId) {
        if (item.answering) early.delete(threadId);
        else drop(threadId, "row-landed");
      } else if (item && path[item.coveredIndex]?.id !== item.coveredId) drop(threadId, "leaf-moved");
      if (early.has(threadId) || running || !fast.has(threadId) || deps.busy(botId, threadId)) return;
      running = true;
      void start(botId, threadId, path)
        .catch(() => drop(threadId, "failed"))
        .finally(() => { running = false; });
    },
    summarizer(threadId, signal, call) {
      return (prompt) => {
        if (early.get(threadId)?.answering) {
          const text = take(threadId, prompt);
          if (text !== undefined) return Promise.resolve(text);
        }
        const controller = new AbortController();
        return new Promise<string>((resolve, reject) => {
          const own: Pending = { prompt, resolve, controller };
          pending.set(threadId, own);
          call(prompt, AbortSignal.any([signal, controller.signal])).then(resolve, reject).finally(() => {
            if (pending.get(threadId) === own) pending.delete(threadId);
          });
        });
      };
    },
    answer(threadId) {
      const item = early.get(threadId);
      if (!item) return;
      if (!item.texts) return drop(threadId, "still-running");
      item.answering = true;
      const call = pending.get(threadId);
      if (!call) return;
      const text = take(threadId, call.prompt);
      if (text === undefined) return;
      pending.delete(threadId);
      call.resolve(text);
      call.controller.abort();
    },
    dispose() {
      disposed = true;
      for (const item of early.values()) item.controller.abort();
      early.clear();
      pending.clear();
      settledAt.clear();
      fast.clear();
    },
  };
}
