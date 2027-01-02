import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  estimateContextTokens,
  isFallbackSummary,
  planCompaction,
  prepareModelContext,
  type SummaryCallRecord,
} from "./context-compaction.ts";
import { AntigravityDriver } from "./drivers/antigravity.ts";
import type { Message, TaskRecord } from "./store.ts";
import { createSummaryBuild, inlineDeadlineMs, inlineSummarizer } from "./summary-build.ts";
import type { ContextCompactionV1 } from "../shared/context-compaction.ts";

// Setup imports context-steps through message-db before the fake model clock takes over.
vi.hoisted(() => { vi.resetModules(); });
vi.mock("node:timers/promises", async (original) => ({
  ...await original<typeof import("node:timers/promises")>(),
  setImmediate: () => Promise.resolve(),
}));

const WINDOW = 200_000;
const GOOD_SUMMARY = `Prior model summary covering earlier verified milestones.\n${"Earlier verified release work and decisions retained across turns. ".repeat(55).trim()}`;
const modelSummary = (tag: string) =>
  `SUMMARY\n${tag}\n${"Verified release evidence, decisions, and standing goals kept intact. ".repeat(45).trim()}`;

const textRow = (id: string, text: string, role: "user" | "bot" = "user", at = 1_000): Message => ({
  id,
  at,
  role,
  kind: "text",
  text,
});

// Existing good model summary + 23 turns (~4,400 tokens each) -> over 100k budget,
// tail keeps the newest 8 turns (~35.2k), old (~66k) splits cleanly into 2 batches.
function twoBatchChat(): Message[] {
  const pad = "Detailed technical log line for context sizing and batch verification. ".repeat(184).trim();
  const rows: Message[] = [
    textRow("early-u", "Earlier milestone request", "user", 100),
    textRow("early-b", "Earlier milestone answer", "bot", 101),
    textRow("kept-u", "Kept turn request before summary row", "user", 150),
    textRow("kept-b", "Kept turn answer before summary row", "bot", 151),
    {
      id: "good-summary",
      at: 200,
      role: "bot",
      kind: "compaction",
      compaction: {
        v: 1,
        summary: GOOD_SUMMARY,
        coveredThroughId: "early-b",
        firstKeptId: "kept-u",
        contextWindow: WINDOW,
        estimatedTokensBefore: 101_000,
        sourceMessageCount: 2,
      },
    },
  ];
  for (let index = 0; index < 23; index++) {
    const marker = index === 0 ? "BATCH1-MARKER" : index === 10 ? "BATCH2-MARKER" : index === 22 ? "RECENT-MARKER" : `TURN-${index}`;
    rows.push(
      textRow(`t${index}-u`, `Request ${marker} for step ${index}`, "user", 1_000 + index * 2),
      textRow(`t${index}-b`, `Answer ${marker}: ${pad}`, "bot", 1_001 + index * 2),
    );
  }
  return rows;
}

// 2-batch chat whose remaining turns after batch 1 still exceed the 60-turn cap,
// so batch 2 still runs as a single batch on top of the saved batch 1 checkpoint.
function twoBatchContinuingChat(): Message[] {
  const big = "Detailed technical log line for context sizing and batch verification. ".repeat(175).trim();
  const medium = "Recent context line kept in the verbatim tail after compaction. ".repeat(62).trim();
  const rows: Message[] = [
    textRow("early-u", "Earlier milestone request", "user", 100),
    textRow("early-b", "Earlier milestone answer", "bot", 101),
    textRow("kept-u", "Kept turn request before summary row", "user", 150),
    textRow("kept-b", "Kept turn answer before summary row", "bot", 151),
    {
      id: "good-summary",
      at: 200,
      role: "bot",
      kind: "compaction",
      compaction: {
        v: 1,
        summary: GOOD_SUMMARY,
        coveredThroughId: "early-b",
        firstKeptId: "kept-u",
        contextWindow: WINDOW,
        estimatedTokensBefore: 101_000,
        sourceMessageCount: 2,
      },
    },
  ];
  let at = 1_000;
  for (let index = 0; index < 15; index++) {
    const marker = index === 0 ? "BATCH1-MARKER" : index === 8 ? "BATCH2-MARKER" : `BIG-${index}`;
    rows.push(
      textRow(`t${index}-u`, `Request ${marker} for step ${index}`, "user", at++),
      textRow(`t${index}-b`, `Answer ${marker}: ${big}`, "bot", at++),
    );
  }
  for (let index = 0; index < 32; index++) {
    rows.push(
      textRow(`s${index}-u`, `Short check ${index}`, "user", at++),
      textRow(`s${index}-b`, `Short answer ${index}`, "bot", at++),
    );
  }
  for (let index = 0; index < 24; index++) {
    const marker = index === 23 ? "RECENT-MARKER" : `TAIL-${index}`;
    rows.push(
      textRow(`r${index}-u`, `Tail request ${marker}`, "user", at++),
      textRow(`r${index}-b`, `Tail answer ${marker}: ${medium}`, "bot", at++),
    );
  }
  return rows;
}

const recycleGrace = (messages: Message[]) => ({
  plan: planCompaction({ messages, contextWindow: WINDOW }),
  taskRecordText: "Goal: keep the long chat moving without losing memory",
  grace: {
    knownWindow: WINDOW,
    requestText: "wake or follow-up turn",
    fresh: false,
    rewound: false,
    recycle: true,
    local: false,
  },
});

function delayedReply(
  delayMs: number,
  result: string | Error,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("summary call aborted"));
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      if (result instanceof Error) reject(result);
      else resolve(result);
    }, delayMs);
  });
}

function harness(options: {
  driverKind?: string;
  textModel?: string;
  textTimeoutMs?: number;
  messages?: Message[];
  generateText?: (prompt: string, opts?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<string>;
} = {}) {
  const driverKind = options.driverKind ?? "claudeAgent";
  const textModel = options.textModel ?? "claude-haiku-5-5";
  const textTimeoutMs = "textTimeoutMs" in options ? options.textTimeoutMs : 90_000;
  const rows = options.messages ?? twoBatchChat();
  const appended: Array<{ id: string; compaction: ContextCompactionV1 }> = [];
  const state = {
    busy: false,
    generateText: options.generateText,
  };
  const store = {
    taskByThread: (_botId: string, threadId: string): TaskRecord | undefined => ({
      threadId,
      title: "Long chat",
      createdAt: 100,
      resumeCursors: {},
    }),
    activePath: () => [...rows],
    activeLeaf: () => rows.at(-1)?.id ?? null,
    messagesFor: () => rows,
    appendCompaction: (_threadId: string, compaction: ContextCompactionV1) => {
      const added: Message = {
        id: `compaction-${appended.length + 1}`,
        at: Date.now(),
        role: "bot",
        kind: "compaction",
        compaction,
      };
      rows.push(added);
      appended.push({ id: added.id, compaction });
      return added;
    },
  };
  const sendInstance = () => ({
    driverKind,
    generateText: state.generateText,
    textModel,
    textTimeoutMs,
  });
  const build = createSummaryBuild({
    store,
    sendInputs: async () => ({
      instance: sendInstance(),
      contextWindow: WINDOW,
      taskRecordText: "Goal: keep the long chat moving without losing memory",
    }),
    busy: () => state.busy,
    userName: () => "User",
  });

  async function runSend(sendId: string, inlineFn?: (prompt: string, opts?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<string>) {
    state.busy = true;
    const sendRow = textRow(sendId, `Send ${sendId}`, "user", Date.now());
    rows.push(sendRow);
    const messagesBefore = store.activePath();
    const instance = {
      driverKind,
      generateText: inlineFn ?? state.generateText,
      textModel,
      textTimeoutMs,
    };
    const startedAt = Date.now();
    const waitedMs = await build.settle("t", instance, 90_000, () => true, {
      grace: recycleGrace(messagesBefore),
    });
    const inlineRecords: SummaryCallRecord[] = [];
    const prepared = await prepareModelContext({
      messages: store.activePath(),
      contextWindow: WINDOW,
      taskRecordText: "Goal: keep the long chat moving without losing memory",
      excludeIds: new Set([sendRow.id]),
      summarize: inlineSummarizer(instance, waitedMs),
      preserveSummary: true,
      onSummaryCall: (record) => inlineRecords.push(record),
    });
    if (prepared.status === "ready" && prepared.compaction) {
      store.appendCompaction("t", prepared.compaction);
    }
    const totalWaitMs = Date.now() - startedAt;
    return { waitedMs, totalWaitMs, prepared, inlineRecords };
  }

  return { rows, appended, state, store, build, runSend, sendInstance };
}

describe("summary wait and preservation across engines", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("completes the 2-batch timeline instead of failing with too little time", async () => {
    const prompts: string[] = [];
    let call = 0;
    const generateText = vi.fn((prompt: string, opts?: { signal?: AbortSignal }) => {
      prompts.push(prompt);
      call++;
      // Batch 1 try 1: invalid chat reply after 7.0 s
      if (call === 1) return delayedReply(7_000, "I don't see a request in your message, just the mention.", opts?.signal);
      // Batch 1 try 2: valid model summary after 57.4 s
      if (call === 2) return delayedReply(57_400, modelSummary("BATCH-1-BUILT"), opts?.signal);
      // Batch 2 try 1: slow valid model summary after 46.7 s (total 111.1 s)
      return delayedReply(46_700, modelSummary("BATCH-2-BUILT"), opts?.signal);
    });
    const inlineGenerate = vi.fn(async () => modelSummary("INLINE-UNUSED"));
    const { appended, build, runSend } = harness({ generateText });
    try {
      build.onSettled("bot", "t");
      await vi.advanceTimersByTimeAsync(5_000);

      const pending = runSend("wake-send", inlineGenerate);
      await vi.advanceTimersByTimeAsync(120_000);
      const { waitedMs, totalWaitMs, prepared } = await pending;

      expect(prepared).toMatchObject({ status: "ready" });
      if (prepared.status !== "ready") return;
      expect(prepared.compacted).toBe(true);
      expect(appended).toHaveLength(1);
      expect(isFallbackSummary(appended[0]!.compaction.summary)).toBe(false);
      expect(appended[0]!.compaction.summary).toContain("BATCH-2-BUILT");
      expect(prepared.compactionId).toBe(appended[0]!.id);
      expect(inlineGenerate).not.toHaveBeenCalled();
      expect(prompts).toHaveLength(3);
      expect(prompts[0]).toContain("BATCH1-MARKER");
      expect(prompts[0]).not.toContain("BATCH2-MARKER");
      expect(prompts[2]).toContain("BATCH2-MARKER");
      expect(prompts[2]).toContain("BATCH-1-BUILT");
      expect(waitedMs).toBe(106_100);
      expect(totalWaitMs).toBe(106_100);
    } finally {
      build.dispose();
    }
  });

  it.each(["error", "cap"] as const)("reuses a finished batch 1 when batch 2 hits %s and finishes only batch 2 inline", async (failure) => {
    const buildPrompts: string[] = [];
    const inlinePrompts: string[] = [];
    let call = 0;
    const buildGenerate = vi.fn((prompt: string, opts?: { signal?: AbortSignal }) => {
      buildPrompts.push(prompt);
      call++;
      if (call === 1) return delayedReply(40_000, modelSummary("BATCH-1-DONE"), opts?.signal);
      if (failure === "error") return delayedReply(10_000, new Error("transient batch 2 error"), opts?.signal);
      return delayedReply(120_000, modelSummary("TOO-LATE"), opts?.signal);
    });
    const inlineGenerate = vi.fn((prompt: string, opts?: { timeoutMs?: number; signal?: AbortSignal }) => {
      inlinePrompts.push(prompt);
      return delayedReply(20_000, modelSummary("BATCH-2-INLINE"), opts?.signal);
    });
    const { appended, build, runSend } = harness({ messages: twoBatchContinuingChat(), generateText: buildGenerate });
    try {
      build.onSettled("bot", "t");
      await vi.advanceTimersByTimeAsync(5_000);

      const pending = runSend("send-after-b1", inlineGenerate);
      await vi.advanceTimersByTimeAsync(200_000);
      const { prepared } = await pending;

      expect(prepared).toMatchObject({ status: "ready" });
      if (prepared.status !== "ready") return;
      expect(appended).toHaveLength(2);
      expect(isFallbackSummary(appended[0]!.compaction.summary)).toBe(false);
      expect(appended[0]!.compaction.summary).toContain("BATCH-1-DONE");
      expect(isFallbackSummary(appended[1]!.compaction.summary)).toBe(false);
      expect(appended[1]!.compaction.summary).toContain("BATCH-2-INLINE");
      expect(appended[1]!.compaction.previousCompactionId).toBe(appended[0]!.id);
      // Inline summarized ONLY batch 2 on top of batch 1, never re-summarizing batch 1.
      expect(inlineGenerate).toHaveBeenCalledTimes(1);
      expect(inlineGenerate).toHaveBeenCalledWith(expect.any(String));
      expect(inlinePrompts[0]).toContain("BATCH-1-DONE");
      expect(inlinePrompts[0]).toContain("BATCH2-MARKER");
      expect(inlinePrompts[0]).not.toContain("BATCH1-MARKER");
      expect(buildPrompts).toHaveLength(2);
    } finally {
      build.dispose();
    }
  });

  it("lands finished batch 1 when an idle background build fails on batch 2", async () => {
    let call = 0;
    const buildGenerate = vi.fn((_prompt: string, opts?: { signal?: AbortSignal }) => {
      call++;
      if (call === 1) return delayedReply(1_000, modelSummary("IDLE-BATCH-1"), opts?.signal);
      return delayedReply(1_000, new Error("network blip"), opts?.signal);
    });
    const { appended, build } = harness({ generateText: buildGenerate });
    try {
      build.onSettled("bot", "t");
      await vi.advanceTimersByTimeAsync(5_000);
      await build.idle();

      expect(appended).toHaveLength(1);
      expect(isFallbackSummary(appended[0]!.compaction.summary)).toBe(false);
      expect(appended[0]!.compaction.summary).toContain("IDLE-BATCH-1");
    } finally {
      build.dispose();
    }
  });

  it.each(["after-wait", "no-wait"] as const)(
    "runs on the last good summary plus newest messages that fit when no summary can be made (%s), writes nothing over it, and rebuilds after the turn",
    async (mode) => {
      const failing = vi.fn((_prompt: string, opts?: { signal?: AbortSignal }) =>
        delayedReply(10_000, new Error("summary engine down"), opts?.signal),
      );
      const { rows, appended, state, build, runSend } = harness({ generateText: failing });
      try {
        if (mode === "after-wait") {
          build.onSettled("bot", "t");
          await vi.advanceTimersByTimeAsync(2_000);
        }
        const pending = runSend("send-fail-all", failing);
        await vi.advanceTimersByTimeAsync(30_000);
        const { prepared } = await pending;

        expect(prepared).toMatchObject({ status: "ready" });
        if (prepared.status !== "ready") return;
        expect(prepared.compacted).toBe(true);
        expect(prepared.compaction).toBeUndefined();
        expect(prepared.compactionId).toBe("good-summary");
        expect(appended).toEqual([]);
        expect(prepared.estimatedTokens).toBeLessThanOrEqual(prepared.budgetTokens);
        expect(estimateContextTokens(prepared.transcript)).toBeLessThanOrEqual(prepared.budgetTokens);
        expect(prepared.transcript[0]!.text).toContain("Prior model summary covering earlier verified milestones.");
        expect(prepared.transcript.at(-1)!.text).toContain("RECENT-MARKER");

        // Turn completes and engine recovers: background build builds a fresh model summary after the turn.
        rows.push(textRow("reply-after-grace", "Turn answered using the good summary.", "bot", Date.now()));
        state.busy = false;
        let rebuildCall = 0;
        state.generateText = vi.fn(async () => modelSummary(`REBUILT-${++rebuildCall}`));
        build.onSettled("bot", "t");
        await build.idle();

        expect(appended).toHaveLength(1);
        expect(isFallbackSummary(appended[0]!.compaction.summary)).toBe(false);
        expect(appended[0]!.compaction.previousCompactionId).toBe("good-summary");
        expect(appended[0]!.compaction.summary).toContain("REBUILT-2");
      } finally {
        build.dispose();
      }
    },
  );

  it("preserves finished batch 1 when inline batch 2 fails and rebuilds only batch 2 after the turn", async () => {
    let call = 0;
    const inlineGenerate = vi.fn(async () => {
      call++;
      if (call === 1) return modelSummary("INLINE-B1-OK");
      throw new Error("inline batch 2 failed");
    });
    const { rows, appended, state, build, runSend } = harness({ messages: twoBatchContinuingChat(), generateText: inlineGenerate });
    try {
      const { prepared } = await runSend("send-inline-partial", inlineGenerate);

      expect(prepared).toMatchObject({ status: "ready" });
      if (prepared.status !== "ready") return;
      expect(appended).toHaveLength(1);
      expect(isFallbackSummary(appended[0]!.compaction.summary)).toBe(false);
      expect(appended[0]!.compaction.summary).toContain("INLINE-B1-OK");
      expect(prepared.transcript[0]!.text).toContain("INLINE-B1-OK");
      expect(prepared.transcript.at(-1)!.text).toContain("RECENT-MARKER");
      expect(prepared.estimatedTokens).toBeLessThanOrEqual(prepared.budgetTokens);

      rows.push(textRow("reply-partial", "Answered on batch 1.", "bot", Date.now()));
      state.busy = false;
      const afterPrompts: string[] = [];
      state.generateText = vi.fn(async (prompt: string) => {
        afterPrompts.push(prompt);
        return modelSummary("REBUILT-B2-ONLY");
      });
      build.onSettled("bot", "t");
      await build.idle();

      expect(afterPrompts).toHaveLength(1);
      expect(afterPrompts[0]).toContain("INLINE-B1-OK");
      expect(afterPrompts[0]).toContain("BATCH2-MARKER");
      expect(afterPrompts[0]).not.toContain("BATCH1-MARKER");
      expect(appended).toHaveLength(2);
      expect(appended[1]!.compaction.previousCompactionId).toBe(appended[0]!.id);
    } finally {
      build.dispose();
    }
  });

  it.each([
    { driverKind: "claudeAgent", textModel: "claude-haiku-5-5", textTimeoutMs: 90_000 },
    { driverKind: "antigravityAgent", textModel: "gemini-3-flash", textTimeoutMs: 120_000 },
    { driverKind: "grokAgent", textModel: "grok-4.20", textTimeoutMs: 90_000 },
    { driverKind: "museAgent", textModel: "muse-spark-1.3", textTimeoutMs: 90_000 },
  ])("gives $driverKind the same 2-batch wait and fresh-inline behaviour", async ({ driverKind, textModel, textTimeoutMs }) => {
    let call = 0;
    const generateText = vi.fn((_prompt: string, opts?: { signal?: AbortSignal }) => {
      call++;
      if (call === 1) return delayedReply(55_000, modelSummary(`${driverKind}-B1`), opts?.signal);
      return delayedReply(45_000, modelSummary(`${driverKind}-B2`), opts?.signal);
    });
    const { appended, build, runSend } = harness({ driverKind, textModel, textTimeoutMs, generateText });
    try {
      build.onSettled("bot", "t");
      await vi.advanceTimersByTimeAsync(5_000);

      const pending = runSend("send-engine", generateText);
      await vi.advanceTimersByTimeAsync(110_000);
      const { waitedMs, prepared } = await pending;

      expect(waitedMs).toBe(95_000);
      expect(prepared.status).toBe("ready");
      expect(appended).toHaveLength(1);
      expect(appended[0]!.compaction.summary).toContain(`${driverKind}-B2`);
      expect(inlineDeadlineMs({ textTimeoutMs }, waitedMs)).toBe(textTimeoutMs);
    } finally {
      build.dispose();
    }
  });

  it("Codex skips inline summaries, cannot hit too-little-time, keeps finished batch 1 and the good summary, and rebuilds after the turn", async () => {
    let call = 0;
    const generateText = vi.fn((_prompt: string, opts?: { signal?: AbortSignal }) => {
      call++;
      if (call === 1) return delayedReply(40_000, modelSummary("CODEX-B1"), opts?.signal);
      return delayedReply(60_000, modelSummary("CODEX-B2"), opts?.signal);
    });
    const { rows, appended, state, build, runSend, sendInstance } = harness({
      messages: twoBatchContinuingChat(),
      driverKind: "codex",
      textModel: "gpt-6.3-astra",
      textTimeoutMs: 90_000,
      generateText,
    });
    try {
      expect(inlineSummarizer(sendInstance(), 0)).toBeUndefined();
      expect(inlineSummarizer(sendInstance(), 90_000)).toBeUndefined();

      build.onSettled("bot", "t");
      // Batch 1 finishes at 40 s; send arrives at 50 s while batch 2 is in flight.
      await vi.advanceTimersByTimeAsync(50_000);
      const { waitedMs, prepared } = await runSend("codex-send", generateText);

      expect(waitedMs).toBe(0);
      expect(prepared).toMatchObject({ status: "ready" });
      if (prepared.status !== "ready") return;
      // Batch 1 was placed; no stand-in was written over it.
      expect(appended).toHaveLength(1);
      expect(isFallbackSummary(appended[0]!.compaction.summary)).toBe(false);
      expect(appended[0]!.compaction.summary).toContain("CODEX-B1");
      expect(prepared.compaction).toBeUndefined();
      expect(prepared.compactionId).toBe(appended[0]!.id);
      expect(prepared.transcript[0]!.text).toContain("CODEX-B1");
      expect(prepared.transcript.at(-1)!.text).toContain("RECENT-MARKER");

      // After the turn settles, Codex rebuilds only batch 2 in the background.
      rows.push(textRow("codex-reply", "Codex answered.", "bot", Date.now()));
      state.busy = false;
      const afterPrompts: string[] = [];
      state.generateText = vi.fn(async (prompt: string) => {
        afterPrompts.push(prompt);
        return modelSummary("CODEX-B2-AFTER");
      });
      build.onSettled("bot", "t");
      await build.idle();

      expect(afterPrompts).toHaveLength(1);
      expect(afterPrompts[0]).toContain("CODEX-B1");
      expect(afterPrompts[0]).not.toContain("BATCH1-MARKER");
      expect(appended).toHaveLength(2);
      expect(appended[1]!.compaction.previousCompactionId).toBe(appended[0]!.id);
    } finally {
      build.dispose();
    }
  });

  it("Gemini exposes textTimeoutMs so settle waits on its background build like Claude, Grok and Muse", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-agy-timeout-"));
    const instance = await AntigravityDriver.create({
      instanceId: "antigravity",
      displayName: undefined,
      enabled: true,
      environment: { HOME: home, USERPROFILE: home },
      config: { cli: "agy", fullAuto: false },
    });
    try {
      expect(instance.textTimeoutMs).toBe(120_000);
    } finally {
      await instance.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("1:1 sends always preserve a good summary in server/index.ts", () => {
    const index = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "index.ts"), "utf8");
    expect(index.includes("preserveSummary: true,")).toBe(true);
    expect(index.includes("preserveSummary: waitedMs > 0,")).toBe(false);
  });
});
