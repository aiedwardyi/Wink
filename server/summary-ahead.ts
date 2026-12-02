import { applicableCompaction, buildCompaction, planCompaction, repairTarget } from "./context-compaction.ts";
import type { Message } from "./store.ts";
import type { SummaryBuildDeps } from "./summary-build.ts";
import { abortable, logSummaryCall } from "./summary-repair.ts";
import { goalsOf } from "./workspace.ts";

// A send this soon after the reply can catch base's build still running.
const FAST_SEND_MS = 90_000;
const AHEAD_CALL_TIMEOUT_MS = 240_000;

interface Early {
  previousId: string | null;
  leafId: string;
  leafIndex: number;
  controller: AbortController;
  model: string;
  /** the task record's goal and plan the early build read */
  plan: string;
  /** turns settled since the early build read the task record */
  turnsOld: number;
  /** each summary request, less its task record, and its model text, set once the early build is ready */
  texts?: Map<string, string>;
  used?: boolean;
}

export interface SummaryAhead {
  /** A send started on this thread: one that follows an edit or a version switch drops the early text. */
  sent(threadId: string, rewound: boolean): void;
  /** A turn settled: in a fast chat under its trigger, summarizes the cut the trigger will make, in memory only. */
  settled(botId: string, threadId: string): void;
  /** The send's own summary: an early text for the same model, goal and plan, and request answers it, else base's call runs; no plan never matches. */
  inline(threadId: string, model: string, summarize: ((prompt: string) => Promise<string>) | undefined, plan: string | undefined): ((prompt: string, key: string) => Promise<string>) | undefined;
  dispose(): void;
}

export function createSummaryAhead(deps: SummaryBuildDeps): SummaryAhead {
  const early = new Map<string, Early>();
  /** the summary row each chat's early build followed: one build until the next row lands */
  const built = new Map<string, string | null>();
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

  /** The early text for this request, or a logged drop on any difference. */
  const take = (threadId: string, key: string, model: string, plan: string | undefined): string | undefined => {
    const item = early.get(threadId);
    if (item && deps.store.activePath(threadId)[item.leafIndex]?.id !== item.leafId) {
      drop(threadId, "leaf-moved");
      return undefined;
    }
    const text = item?.model === model && item.plan === plan ? item.texts?.get(key) : undefined;
    if (text === undefined) {
      drop(threadId, item && item.model !== model ? "model-differs" : item && item.plan !== plan ? "record-differs" : "request-differs");
      return undefined;
    }
    if (!item!.used) console.info(`[summary-ahead] used ${JSON.stringify({ threadId, at: "inline", turnsOld: item!.turnsOld })}`);
    item!.used = true;
    return text;
  };

  const start = async (botId: string, threadId: string, messages: Message[]) => {
    if (repairTarget(messages)) return;
    const settledPrompt = deps.store.taskByThread(botId, threadId)?.nativePrompt;
    const inputs = await deps.sendInputs(botId, threadId, messages);
    if (disposed || !inputs?.instance.generateText) return;
    if (deps.store.activeLeaf(threadId) !== (messages.at(-1)?.id ?? null)) return;
    const planInput = {
      messages,
      contextWindow: inputs.contextWindow,
      excludeIds: inputs.excludeIds,
      reserveTokens: inputs.reserveTokens,
      nativeAt: inputs.nativeAt,
      nativePrompt: inputs.nativeAt && settledPrompt?.cursor === inputs.cursor ? settledPrompt : undefined,
      userName: deps.userName(),
      referenceMessages: deps.store.messagesFor(threadId),
    };
    if (planCompaction(planInput).needed) return;
    const plan = planCompaction({ ...planInput, aim: true });
    if (!plan.needed) return;
    const { instance } = inputs;
    const item: Early = { previousId: plan.previous?.messageId ?? null, leafId: messages.at(-1)!.id, leafIndex: messages.length - 1, controller: new AbortController(), model: inputs.model, plan: inputs.plan, turnsOld: 0 };
    early.set(threadId, item);
    built.set(threadId, item.previousId);
    const texts = new Map<string, string>();
    const { signal } = item.controller;
    const result = await buildCompaction({
      plan,
      messages,
      taskRecordText: inputs.taskRecordText,
      goals: () => goalsOf(botId),
      signal,
      summarize: async (prompt, key) => {
        const text = await abortable(instance.generateText!(prompt, { timeoutMs: AHEAD_CALL_TIMEOUT_MS, signal }), signal);
        texts.set(key, text);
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
    sent(threadId, rewound) {
      if (rewound) drop(threadId, "rewound");
      const at = settledAt.get(threadId);
      if (at !== undefined && Date.now() - at <= FAST_SEND_MS) fast.add(threadId);
      else fast.delete(threadId);
    },
    settled(botId, threadId) {
      if (disposed) return;
      settledAt.set(threadId, Date.now());
      const item = early.get(threadId);
      if (item) item.turnsOld++;
      const path = deps.store.activePath(threadId);
      const previousId = applicableCompaction(path)?.messageId ?? null;
      if (item && item.previousId !== previousId) {
        if (item.used) early.delete(threadId);
        else drop(threadId, "row-landed");
      } else if (item && path[item.leafIndex]?.id !== item.leafId) drop(threadId, "leaf-moved");
      // a later switch to a branch that shares the build's leaf leaves this reply behind
      else if (item && path.length) Object.assign(item, { leafId: path.at(-1)!.id, leafIndex: path.length - 1 });
      if (early.has(threadId) || built.get(threadId) === previousId || running || !fast.has(threadId) || deps.busy(botId, threadId)) return;
      running = true;
      void start(botId, threadId, path)
        .catch(() => drop(threadId, "failed"))
        .finally(() => { running = false; });
    },
    inline(threadId, model, summarize, plan) {
      if (!summarize) return undefined;
      return (prompt, key) => {
        const item = early.get(threadId);
        if (item && !item.texts) drop(threadId, "still-running");
        else if (item) {
          const text = take(threadId, key, model, plan);
          if (text !== undefined) return Promise.resolve(text);
        }
        return summarize(prompt);
      };
    },
    dispose() {
      disposed = true;
      for (const item of early.values()) item.controller.abort();
      early.clear();
      built.clear();
      settledAt.clear();
      fast.clear();
    },
  };
}
