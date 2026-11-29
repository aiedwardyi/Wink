import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fitsOnNativePrompt, isFallbackSummary, nativeReplayBudget, paneNotesForTurn, planCompaction, planSummaryGrace, prepareModelContext, prepareNativeReplay, summarizesOnEstimate, supersededCompactionIds } from "./context-compaction.ts";
import type { Message } from "./store.ts";
import { createSummaryBuild, inlineDeadlineMs, inlineSummarizer } from "./summary-build.ts";
import { countLastTurnToolRounds, countSessionToolRounds, engineIsFresh, nativeSessionTokenBudget, resumeSessionUnseeded, shouldRecycleProviderSession } from "./turn-context.ts";
import type { ContextCompactionV1 } from "../shared/context-compaction.ts";

// Run the production summary wait and recycle choice without booting the server.
const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const from = source.indexOf("  const summaryGrace: SummaryGrace = {");
const prepare = source.slice(from, source.indexOf("\n  const replaysNatively =", from));
const javascript = ts.transpileModule(`async function run(scope) { with (scope) {
${prepare}
  return { summaryWaitMs, summaryWait, prepared, transcript, recycled, recycleDeferred, graceInputs };
} }`, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None } }).outputText;
const runPrepare = new Function(`${javascript}\nreturn run;`)();

const TASK_RECORD = "Goal: preserve context";
const FAT = { first: 10_000, last: 120_000, contextWindow: 200_000 };

type Case = { rewound?: boolean; switched?: boolean; noRoom?: boolean; webReader?: boolean; native?: { last: number; request: string } };

function chat(failingBuilds = 0, buildMs = 80_000) {
  const messages: Message[] = Array.from({ length: 70 }, (_, index) => [
    { id: `u${index}`, at: index * 2, role: "user", kind: "text", text: `request ${index}` },
    { id: `b${index}`, at: index * 2 + 1, role: "bot", kind: "text", text: `outcome ${index} ${"x".repeat(420)}` },
  ] as Message[]).flat();
  const compactions = () => messages.filter((message) => message.kind === "compaction");
  const cuts: Array<{ summaries: number; fallback: boolean }> = [];
  const store = {
    taskByThread: () => undefined,
    activePath: () => [...messages],
    activeLeaf: () => messages.at(-1)?.id ?? null,
    messagesFor: () => messages,
    appendMessage: (_threadId: string, row: Omit<Message, "id" | "at">) => {
      const saved = { ...row, id: `m${messages.length}`, at: messages.length * 2 } as Message;
      messages.push(saved);
      return saved;
    },
    appendCompaction: (_threadId: string, compaction: ContextCompactionV1) => {
      const saved: Message = { id: `summary${compactions().length}`, at: messages.length * 2, role: "bot", kind: "compaction", compaction };
      messages.push(saved);
      return saved;
    },
    clearResumeCursors: vi.fn(() => {
      const last = compactions().at(-1)?.compaction as ContextCompactionV1 | undefined;
      cuts.push({ summaries: compactions().length, fallback: last ? isFallbackSummary(last.summary) : false });
    }),
    markProviderSessionBound: vi.fn(),
  };
  let builds = 0;
  const generateText = vi.fn((_prompt: string, options?: { signal?: AbortSignal }) => {
    if (!options?.signal) return Promise.resolve("SUMMARY\ninline decisions");
    const fails = ++builds <= failingBuilds;
    return new Promise<string>((resolve, reject) => setTimeout(() => fails ? reject(new Error("build failed")) : resolve("SUMMARY\nretained decisions"), buildMs));
  });
  const instance = { driverKind: "claude", generateText, textTimeoutMs: 90_000, adapter: { capabilities: { sessionModelSwitch: "in-session" }, hasBackgroundWork: () => false } };
  let busy = false;
  const summaryBuild = createSummaryBuild({ store, sendInputs: async () => ({ instance, contextWindow: 200_000, taskRecordText: TASK_RECORD }), busy: () => busy, userName: () => "User" });
  const task = { lastInstanceId: "claude", lastModel: "opus", resumeCursors: { claude: "session" } as Record<string, unknown>, resumeSeed: { instanceId: "claude", cursor: "session", compactionId: null as string | null }, usage: {} };
  let sessionPrompt = { ...FAT };

  async function send(options: Case = {}) {
    busy = true;
    const userMessage = store.appendMessage("thread", { role: "user", kind: "text", text: "next request" });
    const messagesBeforeSummary = store.activePath();
    const skipTranscript = new Set([userMessage.id]);
    const window = options.native ? 1_000_000 : 200_000;
    const planBeforeSummary = planCompaction({ messages: messagesBeforeSummary, contextWindow: window, excludeIds: skipTranscript, userName: "User", referenceMessages: messages });
    const capabilities = { sessionModelSwitch: options.switched ? "unsupported" : "in-session" };
    const scope = {
      text: "next request", catalogWindow: window, modelContextWindow: window, requestText: options.native?.request ?? "next request", selectionChanged: Boolean(options.switched),
      engineIsFresh, instanceId: "claude", model: "opus", task: { ...task, lastModel: options.switched ? "sonnet" : "opus" },
      instance: { ...instance, adapter: { ...instance.adapter, capabilities } }, planBeforeSummary, rewound: Boolean(options.rewound),
      shouldRecycleProviderSession, recovering: false, countLastTurnToolRounds, countSessionToolRounds, messagesBeforeSummary, skipTranscript,
      nativeSessionTokenBudget, threadId: "thread",
      sessionPrompt: options.native ? { first: 10_000, last: options.native.last, contextWindow: window } : options.noRoom ? { ...sessionPrompt, last: 146_000 } : sessionPrompt,
      nativeAt: options.native ? 967_000 : null,
      decodeInjectId: () => null, durableTaskRecordText: TASK_RECORD, notesBeforeSummary: null, opts: options.webReader ? { webReader: true } : {}, summaryBuild, planSummaryGrace,
      codexReplayEligible: false, replayRoom: 0, requestTokens: 0, prepareNativeReplay, nativeReplayBudget, fitsOnNativePrompt,
      latencySendId: "send", summarizesOnEstimate, store, holdNotes: undefined, paneNotesForTurn, console,
      bot: { id: "bot", threadId: "thread", rewound: Boolean(options.rewound) }, taskPacketForWrite: () => null, storedTaskRecord: null,
      persistTaskPacket: () => null, stampTaskResumePacket: () => null, closes: { shown: () => null }, taskRecord: null,
      recoveryLatestUserText: "next request", unsettled: "", lastUserInstruction: () => undefined, taskRecordBlock: () => "", statusTurn: false,
      sessionPromptFor: () => sessionPrompt, reactions: {}, prepareModelContext, taskRows: (rows: Message[]) => rows, cfg: {},
      inlineSummarizer, summaryInstance: (value: unknown) => value, goalsOf: () => [], logSummaryCall: () => {}, inlineDeadlineMs,
      nativeCycle: { nativePrompt: undefined, nativeCycleBuilt: false }, startedTurn: (_row: unknown, result: unknown) => result,
      memoryLookup: { ready: () => undefined }, nativePrompt: undefined, ensureChatLatency: () => {}, trace: undefined, markChatLatency: () => {},
      userMessage, supersededCompactionIds, resumeSessionUnseeded, guestSessions: { guestTurn: () => false, ownerTurn: () => {} },
    };
    let done = false;
    const result = (runPrepare(scope) as Promise<{ summaryWaitMs: number; summaryWait?: { mode: string; waitedMs: number; reason?: string }; prepared: { status: string; transcript?: Array<{ text: string }> }; recycled: boolean; recycleDeferred: boolean; graceInputs: Parameters<typeof planSummaryGrace>[0] }>)
      .finally(() => { done = true; });
    await vi.advanceTimersByTimeAsync(0);
    const dispatchedAtOnce = done;
    // base waits on the build here, so the clock has to reach it
    await vi.advanceTimersByTimeAsync(90_000);
    const turn = await result;
    if (turn.recycled) {
      const cursor = `session${store.clearResumeCursors.mock.calls.length}`;
      task.resumeCursors = { claude: cursor };
      task.resumeSeed = { instanceId: "claude", cursor, compactionId: compactions().at(-1)?.id ?? null };
      sessionPrompt = { first: 20_000, last: 25_000, contextWindow: 200_000 };
    } else sessionPrompt = { ...sessionPrompt, last: sessionPrompt.last + 2_000 };
    store.appendMessage("thread", { role: "bot", kind: "text", text: "reply" });
    busy = false;
    summaryBuild.onSettled("bot", "thread");
    await vi.advanceTimersByTimeAsync(0);
    return { ...turn, dispatchedAtOnce };
  }

  return {
    messages, store, cuts, generateText, summaryBuild, send, compactions,
    async building() {
      summaryBuild.onSettled("bot", "thread");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(summaryBuild.inflight("thread")).toBe(true);
    },
  };
}

const standIns = () => vi.mocked(console.info).mock.calls.filter(([line]) => String(line).startsWith("[summary-stand-in] "));

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a recycle send with a summary build running", () => {
  it("sends on the old session at once and recycles after the summary lands", async () => {
    const thread = chat();
    try {
      await thread.building();
      const first = await thread.send();
      expect(first.dispatchedAtOnce).toBe(true);
      expect(first.summaryWaitMs).toBe(0);
      expect(first.recycled).toBe(false);
      expect(first.recycleDeferred).toBe(true);
      expect(thread.store.clearResumeCursors).not.toHaveBeenCalled();
      expect(first.summaryWait).toEqual({ threadId: "thread", sendId: "send", mode: "skipped", waitedMs: 0 });
      expect(thread.compactions()).toHaveLength(1);
      expect((thread.compactions()[0]!.compaction as ContextCompactionV1).summary).toContain("retained decisions");

      const second = await thread.send();
      expect(second.dispatchedAtOnce).toBe(true);
      expect(second.summaryWaitMs).toBe(0);
      expect(second.recycled).toBe(true);
      expect(second.prepared.transcript![0]!.text).toContain("retained decisions");
      expect(thread.cuts).toEqual([{ summaries: 1, fallback: false }]);
      expect(thread.generateText).toHaveBeenCalledOnce();
      expect(standIns()).toEqual([]);
    } finally {
      thread.summaryBuild.dispose();
    }
  });

  it("recycles once across the same sends", async () => {
    const thread = chat();
    try {
      await thread.building();
      await thread.send();
      await thread.send();
      await thread.send();
      expect(thread.store.clearResumeCursors).toHaveBeenCalledOnce();
    } finally {
      thread.summaryBuild.dispose();
    }
  });

  it("keeps the old session through a failed build until the next one lands", async () => {
    const thread = chat(1);
    try {
      await thread.building();
      const first = await thread.send();
      expect(first.dispatchedAtOnce).toBe(true);
      expect(first.recycled).toBe(false);
      expect(thread.compactions()).toHaveLength(0);
      const second = await thread.send();
      expect(second.dispatchedAtOnce).toBe(true);
      expect(second.recycled).toBe(false);
      const third = await thread.send();
      expect(third.recycled).toBe(true);
      expect(third.prepared.transcript![0]!.text).toContain("retained decisions");
      expect(thread.cuts).toEqual([{ summaries: 1, fallback: false }]);
      expect(standIns()).toEqual([]);
    } finally {
      thread.summaryBuild.dispose();
    }
  });

  it("cuts history only after the stand-in lands when every build fails and room runs out", async () => {
    const thread = chat(Infinity);
    try {
      await thread.building();
      expect((await thread.send()).recycled).toBe(false);
      expect(thread.compactions()).toHaveLength(0);
      const last = await thread.send({ noRoom: true });
      expect(last.dispatchedAtOnce).toBe(false);
      expect(last.recycled).toBe(true);
      expect(thread.cuts).toEqual([{ summaries: 1, fallback: true }]);
      expect(standIns()).toHaveLength(1);
    } finally {
      thread.summaryBuild.dispose();
    }
  });

  it.each([
    ["a rewind", { rewound: true }],
    ["a model switch", { switched: true }],
    ["no room on the old session", { noRoom: true }],
    ["a borrowed web reader", { webReader: true }],
  ] as const)("keeps the wait for %s", async (_name, options) => {
    const thread = chat();
    try {
      await thread.building();
      const turn = await thread.send(options);
      expect(turn.dispatchedAtOnce).toBe(false);
      expect(turn.summaryWaitMs).toBe(60_000);
      expect(turn.summaryWait).toEqual(expect.objectContaining({ mode: "waited", waitedMs: 60_000, reason: "session-recycle" }));
      expect(turn.prepared.transcript![0]!.text).toContain("retained decisions");
    } finally {
      thread.summaryBuild.dispose();
    }
  });

  it.each([
    ["sends on the old native session under half its compact point", 280_000, 1_000, 0],
    ["sends on the old native session just under half its compact point", 482_480, 3_000, 0],
    ["keeps the wait just over half the native compact point", 482_481, 3_000, 60_000],
    ["keeps the wait on a nearly full native session with a short request", 965_000, 44, 60_000],
    ["keeps the wait on a nearly full native session that still fits the request", 965_000, 1_000, 60_000],
    ["keeps the wait when the request would pass the native compact point", 965_000, 143_044, 60_000],
  ] as const)("%s", async (_name, last, chars, waitedMs) => {
    const thread = chat();
    try {
      await thread.building();
      const turn = await thread.send({ native: { last, request: "x".repeat(chars) } });
      expect(turn.dispatchedAtOnce).toBe(waitedMs === 0);
      expect(turn.summaryWaitMs).toBe(waitedMs);
      expect(turn.recycled).toBe(waitedMs > 0);
      expect(turn.recycleDeferred).toBe(waitedMs === 0);
    } finally {
      thread.summaryBuild.dispose();
    }
  });

  it("keeps the dispatch wait when the system update leaves the old native session no room", async () => {
    const thread = chat();
    try {
      await thread.building();
      const turn = await thread.send({ native: { last: 480_000, request: "next request" } });
      expect(turn.recycleDeferred).toBe(true);
      const { grace } = turn.graceInputs;
      expect(planSummaryGrace({ ...turn.graceInputs, grace: { ...grace, requestText: "next request" } }).safe).toBe(true);
      expect(planSummaryGrace({ ...turn.graceInputs, grace: { ...grace, requestText: "x".repeat(21_000) + "next request" } })).toEqual({ safe: false, reason: "headroom" });
    } finally {
      thread.summaryBuild.dispose();
    }
  });

  it("never reaches the 90 s cap for a build that outlasts it", async () => {
    const thread = chat(0, 120_000);
    try {
      await thread.building();
      const turns = [await thread.send(), await thread.send(), await thread.send()];
      expect(turns.map((turn) => [turn.summaryWaitMs, turn.recycled])).toEqual([[0, false], [0, false], [0, true]]);
      expect(thread.cuts).toEqual([{ summaries: 1, fallback: false }]);
      expect(standIns()).toEqual([]);
    } finally {
      thread.summaryBuild.dispose();
    }
  });

  it("keeps the cap's stand-in when the wait is kept", async () => {
    const thread = chat(0, 120_000);
    try {
      await thread.building();
      const turn = await thread.send({ noRoom: true });
      expect(turn.summaryWaitMs).toBe(90_000);
      expect(turn.recycled).toBe(true);
      expect(thread.cuts).toEqual([{ summaries: 1, fallback: true }]);
      expect(standIns()).toHaveLength(1);
    } finally {
      thread.summaryBuild.dispose();
    }
  });
});
