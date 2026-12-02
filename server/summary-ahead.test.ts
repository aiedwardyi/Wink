import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applicableCompaction, fitsOnNativePrompt, nativeCompactAt, planCompaction, planSummaryGrace, prepareModelContext, summarizesOnEstimate } from "./context-compaction.ts";
import type { Message } from "./store.ts";
import { createSummaryBuild, inlineSummarizer } from "./summary-build.ts";
import { nativeSessionTokenBudget, resumeSessionUnseeded, sessionPromptFor, shouldRecycleProviderSession } from "./turn-context.ts";

const mark = (id: string) => "[#" + id + "#]";
const message = (id: string, text: string, patch: Partial<Message> = {}): Message => ({ id, at: 1_000, role: "user", kind: "text", text: mark(id) + " " + text, ...patch });
const filler = (tokens: number) => "the harbor lights came on early and the tide was calm.\n".repeat(Math.max(0, Math.ceil((tokens * 3) / 55)));
const turn = (id: string, userTokens: number, botTokens: number, botText?: string) => [
  message(id + "-u", "request\n" + filler(userTokens)),
  message(id + "-b", (botText ?? "outcome") + "\n" + filler(botTokens), { role: "bot" }),
];

interface Engine { instanceId: string; window: number; catalogWindow: number | null; nativeAt: number | null; turnInputIsPromptSize: boolean }

function world(engine: Engine, buildMs: number, inlineMs: number) {
  const threads = new Map<string, Message[]>();
  const appended: string[] = [];
  const dropped: string[] = [];
  const unused: string[] = [];
  const used: Array<{ at: string; turnsOld: number }> = [];
  const prompts: string[] = [];
  const calls = { build: 0, inline: 0, aborted: 0, pending: 0, promptBytes: 0 };
  const session = { hasProbe: true, cover: true };
  const state = {
    busy: false,
    engine,
    cursor: "session" as string | undefined,
    seed: { instanceId: engine.instanceId, cursor: "session", compactionId: null as string | null },
    nativePrompt: undefined as { cursor: string; first: number; last: number; growth?: number } | undefined,
    lastInput: undefined as number | undefined,
    record: "Goal: build",
    plan: "build",
  };
  const store = {
    taskByThread: () => ({ nativePrompt: state.nativePrompt }) as never,
    activePath: (threadId: string) => [...(threads.get(threadId) ?? [])],
    activeLeaf: (threadId: string) => threads.get(threadId)?.at(-1)?.id ?? null,
    messagesFor: (threadId: string) => threads.get(threadId) ?? [],
    appendCompaction: (threadId: string, value: never) => {
      const added: Message = { id: "row-" + appended.length, at: 10_000, role: "bot", kind: "compaction", compaction: value };
      threads.get(threadId)!.push(added);
      appended.push(added.id);
      return added;
    },
  };
  const slow = (ms: number, kind: "build" | "inline") => (prompt: string, opts?: { signal?: AbortSignal }) => {
    calls[kind]++;
    calls.pending++;
    calls.promptBytes += Buffer.byteLength(prompt, "utf8");
    prompts.push(prompt);
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => { calls.pending--; resolve("SUMMARY\nshort"); }, ms);
      opts?.signal?.addEventListener("abort", () => { clearTimeout(timer); calls.pending--; calls.aborted++; reject(new Error("aborted")); });
    });
  };
  const buildText = slow(buildMs, "build");
  const sendInstance = { generateText: slow(inlineMs, "inline"), textTimeoutMs: 90_000 };
  const build = createSummaryBuild({
    store: store as never,
    sendInputs: async () => ({
      instance: { driverKind: "claude", generateText: buildText, textModel: "summary-model", textTimeoutMs: 90_000 } as never,
      contextWindow: state.engine.window,
      taskRecordText: state.record,
      nativeAt: state.engine.nativeAt,
      cursor: state.cursor,
      model: state.engine.instanceId,
      plan: state.plan,
    }),
    busy: () => state.busy,
    userName: () => "User",
  });
  vi.spyOn(console, "info").mockImplementation((line: unknown) => {
    const text = String(line);
    if (text.startsWith("[summary-build] dropped ")) dropped.push(JSON.parse(text.slice("[summary-build] dropped ".length)).reason);
    if (text.startsWith("[summary-ahead] unused ")) unused.push(JSON.parse(text.slice("[summary-ahead] unused ".length)).reason);
    if (text.startsWith("[summary-ahead] used ")) used.push(JSON.parse(text.slice("[summary-ahead] used ".length)));
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});

  // startClaimedTurn's summary statements (server/index.ts) over the fake store
  const sendNow = async (threadId: string, userId: string, text: string, opts: { probe?: string; fresh?: boolean } = {}) => {
    const startedAt = Date.now();
    const { instanceId, window, catalogWindow, nativeAt, turnInputIsPromptSize } = state.engine;
    threads.get(threadId)!.push(message(userId, text));
    state.record = `Goal: ${text.split("\n")[0]}\nInstruction: ${userId}`;
    state.busy = true;
    const skip = new Set([userId]);
    const messagesBefore = store.activePath(threadId);
    const sessionPrompt = sessionPromptFor({ report: state.nativePrompt as never, cursor: state.cursor, model: "model", catalogWindow });
    const nativePrompt = nativeAt && state.nativePrompt?.cursor === state.cursor ? state.nativePrompt : undefined;
    const nativeCycle = { nativePrompt, nativeCycleBuilt: build.nativeCycleBuilt(threadId, nativePrompt, nativeAt) };
    const plan = planCompaction({ messages: messagesBefore, contextWindow: window, excludeIds: skip, nativeAt, ...nativeCycle, userName: "User", referenceMessages: store.messagesFor(threadId) });
    const recycleInputs = {
      rewound: false, recovering: false, lastTurnToolRounds: 0, sessionToolRounds: 0,
      lastTurnInputTokens: state.lastInput,
      nativeTokenBudget: turnInputIsPromptSize && catalogWindow ? nativeSessionTokenBudget(catalogWindow) : 0,
      sessionPrompt,
    };
    const summaryGrace = {
      knownWindow: catalogWindow === null ? null : Math.min(catalogWindow, window),
      requestText: text,
      fresh: opts.fresh === true,
      rewound: false,
      recycle: shouldRecycleProviderSession({
        compacted: false, ...recycleInputs,
        ...(nativeAt ? { native: true, reseedTokens: plan.needed ? plan.estimatedTokensBefore : plan.status === "fits" ? plan.estimatedTokens : undefined } : {}),
      }),
      local: false,
      nativeAt,
      native: { instanceId, cursor: state.cursor, seed: state.seed, prompt: sessionPrompt },
    };
    const graceInputs = { plan, grace: summaryGrace, taskRecordText: "Goal: build" };
    const graceBefore = planSummaryGrace(graceInputs as never);
    const sessionResumes = graceBefore.safe;
    const inflight = build.inflight(threadId);
    const summarySkipped = sessionResumes && (inflight || fitsOnNativePrompt(plan));
    const waits: Array<{ reason?: string; mode?: string }> = [];
    const settleWaitMs = await build.settle(threadId, sendInstance, 90_000, () => summarizesOnEstimate(plan), { grace: graceInputs as never, onWait: (wait) => waits.push(wait), rewound: false });
    const active = summarySkipped ? messagesBefore : store.activePath(threadId);
    const inlineBefore = calls.inline;
    const prepared = await prepareModelContext({
      messages: active, contextWindow: window, taskRecordText: "Goal: build", excludeIds: skip, nativeAt,
      ...(sessionResumes ? nativeCycle : {}),
      summaryGrace: summarySkipped ? summaryGrace as never : undefined,
      plan: summarySkipped ? plan : undefined,
      userName: "User", referenceMessages: store.messagesFor(threadId),
      summarize: build.inline(threadId, instanceId, inlineSummarizer(sendInstance, settleWaitMs), state.plan),
    });
    if (prepared.status !== "ready") throw new Error("not ready: " + prepared.status);
    let latestCompactionId = prepared.compactionId ?? null;
    if (prepared.compaction) latestCompactionId = store.appendCompaction(threadId, prepared.compaction as never).id;
    if (prepared.compaction && nativePrompt && sessionResumes) build.markNativeBuilt(threadId, nativePrompt.last);
    const compactedThisTurn = Boolean(prepared.compaction);
    const unseeded = !opts.fresh && resumeSessionUnseeded({ instanceId, cursor: state.cursor, seed: state.seed, latestCompactionId, expanded: prepared.expanded, native: Boolean(nativeAt) });
    const recycled = shouldRecycleProviderSession({
      compacted: compactedThisTurn || unseeded, ...recycleInputs,
      ...(nativeAt ? { native: !unseeded, reseedTokens: prepared.estimatedTokens } : {}),
    });
    const replayed = JSON.stringify(prepared.transcript);
    const path = store.activePath(threadId);
    const found = applicableCompaction(path);
    const coveredIndex = found && !("unsupported" in found) ? found.coveredIndex : -1;
    const texts = (rows: Message[]) => rows.filter((row) => row.kind === "text" && row.id !== userId);
    const missingTail = !session.cover || summarySkipped ? [] : texts(path.slice(coveredIndex + 1)).filter((row) => !replayed.includes(mark(row.id))).map((row) => row.id);
    const missingCovered = !session.cover ? [] : texts(path.slice(0, coveredIndex + 1)).filter((row) => !prompts.some((prompt) => prompt.includes(mark(row.id)))).map((row) => row.id);
    const replays = recycled || opts.fresh === true;
    if (replays && opts.probe) session.hasProbe = replayed.includes(opts.probe);
    const result = {
      turns: texts(active).filter((row) => row.role === "user").length,
      planNeeded: plan.needed, grace: graceBefore.safe ? "safe" : (graceBefore as { reason: string }).reason, sessionResumes, inflight, summarySkipped,
      settleWaitMs, waitReason: waits.at(-1)?.reason ?? waits.at(-1)?.mode ?? null,
      inlineCalls: calls.inline - inlineBefore,
      sendWaitMs: Date.now() - startedAt,
      standIn: Boolean(prepared.compaction && /Model summary unavailable/.test(JSON.stringify(prepared.compaction))),
      compactedThisTurn, unseeded, recycled,
      replayTokens: prepared.estimatedTokens,
      modelHasProbe: opts.probe ? session.hasProbe : undefined,
      missingTail, missingCovered,
      rows: appended.length,
      row: (found && !("unsupported" in found) ? found.value.coveredThroughId : null) as string | null,
    };
    if (replays) {
      state.cursor = "session-" + userId;
      state.seed = { instanceId, cursor: state.cursor, compactionId: latestCompactionId };
      state.nativePrompt = undefined;
      state.lastInput = undefined;
    }
    return result;
  };
  const run = async <T>(pending: Promise<T>) => {
    let done = false;
    void pending.then(() => { done = true; }, () => { done = true; });
    await vi.advanceTimersByTimeAsync(0);
    while (!done) await vi.advanceTimersByTimeAsync(250);
    return pending;
  };
  const send = (threadId: string, userId: string, text: string, opts?: { probe?: string; fresh?: boolean }) => run(sendNow(threadId, userId, text, opts));
  const reply = (threadId: string, id: string, tokens: number) => {
    threads.get(threadId)!.push(message(id, "outcome\n" + filler(tokens), { role: "bot" }));
    state.record += `\nSettled: ${id}`;
    state.busy = false;
    build.onSettled("bot", threadId);
  };
  const settle = (threadId: string) => { state.busy = false; build.onSettled("bot", threadId); };
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const drain = async () => {
    const from = Date.now();
    await wait(0);
    for (let step = 0; step < 4_000 && (build.inflight("t") || calls.pending > 0); step++) await wait(500);
    return Date.now() - from;
  };
  return { threads, appended, dropped, unused, used, prompts, calls, session, state, store, build, send, sendNow, run, reply, settle, wait, drain };
}

type World = ReturnType<typeof world>;
type Sent = Awaited<ReturnType<World["send"]>>;

const CLAUDE_1M: Engine = { instanceId: "claude", window: 1_000_000, catalogWindow: 1_000_000, nativeAt: nativeCompactAt("claudeAgent", "claude-opus", 1_000_000, {}), turnInputIsPromptSize: false };
const CLAUDE_200K: Engine = { instanceId: "claude", window: 200_000, catalogWindow: 200_000, nativeAt: null, turnInputIsPromptSize: false };
const GROK_500K: Engine = { instanceId: "grok", window: 500_000, catalogWindow: 500_000, nativeAt: null, turnInputIsPromptSize: true };
const CHECK = "checksum 7f3a9c";

const waited = (sends: Sent[]) => sends.filter((sent) => sent.sendWaitMs > 0).length;
const recycleAt = (sends: Sent[]) => sends.flatMap((sent, at) => sent.recycled ? [at + 1] : []);
const firstSendPerRow = (sends: Sent[]) => {
  const first: Record<string, number> = {};
  sends.forEach((sent, at) => { if (sent.row && !(sent.row in first)) first[sent.row] = at + 1; });
  return first;
};
const lost = (sends: Sent[]) => sends.flatMap((sent) => [...sent.missingTail, ...sent.missingCovered]);

async function walk(w: World, turns: number, user: number, bot: number, pauseMs: number) {
  w.threads.set("t", turn("a0", user, bot));
  w.settle("t");
  const sends: Sent[] = [];
  for (let index = 1; index <= turns; index++) {
    await w.wait(pauseMs);
    sends.push(await w.send("t", "s" + index, "request\n" + filler(user)));
    await w.wait(8_000);
    w.reply("t", "r" + index, bot);
  }
  return sends;
}

describe("summary ahead", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("a heavy chat at 5 s pace waits on base's build only at its triggers and keeps base's rows", async () => {
    const w = world(CLAUDE_200K, 27_000, 27_000);
    const sends = await walk(w, 100, 300, 2_700, 5_000);
    expect(sends.flatMap((sent, at) => sent.sendWaitMs ? [at + 1] : [])).toEqual([33, 54, 75, 96]);
    expect(w.used).toEqual([]);
    expect(recycleAt(sends)).toEqual([33, 54, 75, 96]);
    expect(firstSendPerRow(sends)).toEqual({ r20: 33, r41: 54, r62: 75, r83: 96 });
    expect(lost(sends)).toEqual([]);
    expect(w.unused).toEqual(["row-landed", "row-landed", "row-landed", "row-landed"]);
  });

  it("a light chat at 3 s pace with 81 s builds waits on base's build only at its triggers and keeps base's rows", async () => {
    const w = world(GROK_500K, 81_000, 27_000);
    const sends = await walk(w, 110, 50, 300, 3_000);
    expect(sends.flatMap((sent, at) => sent.sendWaitMs ? [at + 1] : [])).toEqual([61, 98]);
    expect(w.used).toEqual([]);
    expect(recycleAt(sends)).toEqual([61, 98]);
    expect(firstSendPerRow(sends)).toEqual({ r36: 61, r73: 98 });
    expect(lost(sends)).toEqual([]);
  });

  it.each<[string, (w: World) => void, number[]]>([
    ["a task record rewritten every turn", () => {}, [61]],
    ["an edited covered message", (w) => { w.threads.get("t")![4] = { ...w.threads.get("t")![4]!, text: mark("s2") + " request, edited" }; }, [61]],
    ["another model with the same window", (w) => { w.state.engine = { ...GROK_500K, instanceId: "grok-fast" }; }, [55, 61]],
    ["a new plan in the task record", (w) => { w.state.plan = "ship"; }, [61]],
  ])("with %s a send that waits on base's build gets base's own text", async (_name, change, recycles) => {
    const w = world(GROK_500K, 81_000, 27_000);
    w.threads.set("t", turn("a0", 50, 300));
    w.settle("t");
    const sends: Sent[] = [];
    for (let index = 1; index <= 62; index++) {
      await w.wait(3_000);
      if (index === 55) change(w);
      sends.push(await w.send("t", "s" + index, "request\n" + filler(50)));
      await w.wait(8_000);
      w.reply("t", "r" + index, 300);
    }
    expect(w.unused).toEqual(["row-landed"]);
    expect(w.used).toEqual([]);
    expect(sends.map((sent) => sent.sendWaitMs).filter(Boolean)).toEqual([78_000]);
    expect(recycleAt(sends)).toEqual(recycles);
    expect(firstSendPerRow(sends)).toEqual({ r36: 61 });
  });

  it("drops an early text whose chat was rewound and builds no other before base's row", async () => {
    const w = world(GROK_500K, 81_000, 27_000);
    const sends = await walk(w, 52, 50, 300, 3_000);
    w.threads.set("t", w.threads.get("t")!.slice(0, 40));
    w.settle("t");
    for (let index = 0; index < 50; index++) {
      await w.wait(3_000);
      sends.push(await w.send("t", "n" + index, "request\n" + filler(50)));
      await w.wait(8_000);
      w.reply("t", "m" + index, 300);
    }
    expect(w.unused).toEqual(["leaf-moved"]);
    expect(w.used).toEqual([]);
    expect(w.calls.build, "one early build and base's").toBe(2);
    expect(waited(sends)).toBe(1);
    expect(lost(sends)).toEqual([]);
  });

  it.each([45, 38])("drops an early text whose chat was rewound to turn %i, after its cut, and builds no other before base's row", async (turns) => {
    const w = world(GROK_500K, 81_000, 27_000);
    const sends = await walk(w, 52, 50, 300, 3_000);
    w.threads.set("t", w.threads.get("t")!.slice(0, turns * 2));
    w.settle("t");
    for (let index = 0; index < 66 - turns; index++) {
      await w.wait(3_000);
      sends.push(await w.send("t", "n" + index, "request\n" + filler(50)));
      await w.wait(8_000);
      w.reply("t", "m" + index, 300);
    }
    expect(w.unused).toEqual(["leaf-moved"]);
    expect(w.used).toEqual([]);
    expect(w.calls.build, "one early build and base's").toBe(2);
    expect(w.prompts.slice(1).every((prompt) => prompt.includes("Instruction: n")), "every summary after the rewind reads the new branch's record").toBe(true);
    expect(waited(sends)).toBe(1);
    expect(lost(sends)).toEqual([]);
    expect(recycleAt(sends)).toEqual([114 - turns]);
    expect(firstSendPerRow(sends)).toEqual({ r36: 114 - turns });
  });

  it("drops an early text on a switch to another branch, before any turn settles there", async () => {
    const w = world(GROK_500K, 81_000, 27_000);
    await walk(w, 58, 50, 300, 3_000);
    w.threads.set("t", [...w.threads.get("t")!.slice(0, 88), ...Array.from({ length: 17 }, (_, index) => turn("b" + index, 50, 300)).flat()]);
    await w.wait(3_000);
    const sent = await w.send("t", "n0", "request\n" + filler(50));
    expect(w.unused).toEqual(["leaf-moved"]);
    expect(w.used).toEqual([]);
    expect(sent).toMatchObject({ compactedThisTurn: true, inlineCalls: 1, row: "r36" });
  });

  it("an early build still running when the send waits is dropped once base's row lands", async () => {
    const w = world(GROK_500K, 200_000, 27_000);
    const sends = await walk(w, 62, 50, 300, 3_000);
    expect(w.unused).toEqual(["row-landed"]);
    expect(recycleAt(sends)).toEqual([61]);
    expect(w.calls.aborted).toBeGreaterThan(0);
  });

  it("builds nothing early in a chat whose sends come over 90 s after the reply", async () => {
    const w = world(GROK_500K, 27_000, 27_000);
    const sends = await walk(w, 70, 50, 300, 95_000);
    expect(w.calls.build).toBe(1);
    expect(recycleAt(sends)).toEqual([61]);
  });

  it("a native chat recycles at base's turn", async () => {
    for (const [turns, user, bot, prompt, growth, sendsFrom, firstRecycle, unused] of [
      [49, 300, 2_900, 262_000, 4_000, 49, 61, ["row-landed"]],
      [30, 1_000, 11_200, 700_000, 12_000, 30, 44, []],
    ] as const) {
      const w = world(CLAUDE_1M, 27_000, 27_000);
      w.threads.set("t", Array.from({ length: turns }, (_, index) => turn("a" + index, user, bot, index === 3 ? CHECK : undefined)).flat());
      w.state.nativePrompt = { cursor: "session", first: 45_000, last: prompt, growth };
      w.settle("t");
      await w.drain();
      const sends: Sent[] = [];
      for (let index = sendsFrom; index <= firstRecycle; index++) {
        await w.wait(60_000);
        sends.push(await w.send("t", "s" + index, "what was the checksum?", { probe: CHECK }));
        if (w.state.nativePrompt) w.state.nativePrompt = { ...w.state.nativePrompt, last: w.state.nativePrompt.last + growth };
        await w.wait(20_000);
        w.reply("t", "r" + index, bot);
        await w.drain();
      }
      expect(sends.find((sent) => sent.recycled)?.turns).toBe(firstRecycle);
      expect(sends.find((sent) => sent.modelHasProbe === false)?.turns).toBe(firstRecycle);
      expect(w.unused).toEqual(unused);
    }
  });

  it("a wider model after 49 turns sends without waiting at turn 61", async () => {
    const w = world(CLAUDE_200K, 27_000, 27_000);
    w.threads.set("t", Array.from({ length: 49 }, (_, index) => turn("a" + index, 50, 300)).flat());
    w.settle("t");
    await w.drain();
    w.state.engine = GROK_500K;
    const sends: Sent[] = [];
    for (let index = 49; index < 62; index++) {
      await w.wait(60_000);
      sends.push(await w.send("t", "s" + index, "next question", { fresh: index === 49 }));
      await w.wait(20_000);
      w.reply("t", "r" + index, 300);
      await w.drain();
    }
    expect(waited(sends)).toBe(0);
    expect(w.calls.inline).toBe(0);
    expect(w.appended).toHaveLength(1);
    expect(sends.at(-1)).toMatchObject({ turns: 61, recycled: true });
  });

  it("one big paste after an early point leaves the next send no wait", async () => {
    const w = world(CLAUDE_200K, 27_000, 27_000);
    w.threads.set("t", Array.from({ length: 20 }, (_, index) => turn("a" + index, 250, 4_000)).flat());
    w.settle("t");
    await w.drain();
    await w.wait(60_000);
    await w.send("t", "paste", "read this log\n" + filler(80_000));
    await w.wait(20_000);
    w.reply("t", "paste-reply", 1_000);
    await w.drain();
    await w.wait(300_000);
    const next = await w.send("t", "next", "and what next?");
    expect(next).toMatchObject({ sendWaitMs: 0, inlineCalls: 0, recycled: true, rows: 1 });
  });

  it("a send on a wider model aborts base's running build, so no old-window row lands", async () => {
    const w = world(CLAUDE_200K, 27_000, 27_000);
    w.threads.set("t", Array.from({ length: 35 }, (_, index) => turn("a" + index, 300, 2_700, index === 3 ? CHECK : undefined)).flat());
    w.settle("t");
    await w.wait(1_000);
    w.state.engine = GROK_500K;
    const sends: Sent[] = [];
    for (let index = 0; index < 5; index++) {
      sends.push(await w.send("t", "s" + index, "what was the checksum?", { probe: CHECK, fresh: index === 0 }));
      await w.wait(20_000);
      w.reply("t", "r" + index, 300);
      await w.drain();
      await w.wait(60_000);
    }
    expect(w.calls.aborted).toBe(1);
    expect(w.appended).toEqual([]);
    expect(sends.map((sent) => sent.modelHasProbe)).toEqual([true, true, true, true, true]);
  });
});
