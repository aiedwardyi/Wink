import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildCompaction, isFallbackSummary, planCompaction, prepareModelContext } from "./context-compaction.ts";
import { Store, type Message, type TaskRecord } from "./store.ts";
import { createSummaryBuild, inlineDeadlineMs, inlineSummarizer } from "./summary-build.ts";
import { createSummaryRepair } from "./summary-repair.ts";
import { TYPED_VALUES_HEADER } from "./typed-values.ts";
import * as workspace from "./workspace.ts";
import type { ContextCompactionV1 } from "../shared/context-compaction.ts";

const MINUTE = 60_000;
const WINDOW = 200_000;

const message = (id: string, text: string, patch: Partial<Message> = {}): Message => ({
  id,
  at: 1_000,
  role: "user",
  kind: "text",
  text,
  ...patch,
});

// Over the 60 user-turn cap, under the token budget: the summary input fits one batch.
function overBudgetThread(prefix: string, turns = 70): Message[] {
  return Array.from({ length: turns }, (_, index) => [
    message(`${prefix}u${index}`, `request ${index}`),
    message(`${prefix}b${index}`, `outcome ${index}`, { role: "bot" }),
  ]).flat();
}

const day = `${String(new Date(1_000).getMonth() + 1).padStart(2, "0")}-${String(new Date(1_000).getDate()).padStart(2, "0")}`;
const valuesBlock = (typed: string[]) => [TYPED_VALUES_HEADER, ...typed.map((text) => `- ${day} ${text}`)].join("\n");
const requestBlock = valuesBlock(Array.from({ length: 36 }, (_, index) => `request ${index + 10}`));

function setup(generateText?: (prompt: string, opts?: { signal?: AbortSignal }) => Promise<string>, events?: Store) {
  const threads = new Map<string, Message[]>();
  const appended: Array<{ threadId: string; id: string; compaction: ContextCompactionV1 }> = [];
  const state = { busy: false, generateText, holdForReplay: false, repairGaveUp: false, window: WINDOW, nativeAt: undefined as number | null | undefined, nativePrompt: undefined as { last: number; growth: number } | undefined, cursor: "session", record: "Goal: build" };
  const store = {
    onChange: events?.onChange.bind(events),
    taskByThread: (_botId: string, threadId: string): TaskRecord | undefined => ({
      threadId, title: "Chat", createdAt: 1_000, resumeCursors: { claude: state.cursor },
      nativePrompt: state.nativePrompt && { cursor: "session", first: 1_000, ...state.nativePrompt },
    }),
    activePath: (threadId: string) => [...(threads.get(threadId) ?? [])],
    activeLeaf: (threadId: string) => threads.get(threadId)?.at(-1)?.id ?? null,
    messagesFor: (threadId: string) => threads.get(threadId) ?? [],
    appendCompaction: (threadId: string, value: ContextCompactionV1) => {
      const added: Message = { id: `build-${appended.length}`, at: 10_000, role: "bot", kind: "compaction", compaction: value };
      threads.get(threadId)!.push(added);
      appended.push({ threadId, id: added.id, compaction: value });
      return added;
    },
  };
  const sendInputs = vi.fn(async (_botId: string, _threadId: string, _messages: Message[]) => ({
      instance: { driverKind: state.holdForReplay ? "codex" : "claudeAgent", generateText: state.generateText, textModel: "claude-haiku-5-5", textTimeoutMs: 90_000 },
      contextWindow: state.window,
      taskRecordText: state.record,
      holdForReplay: state.holdForReplay,
      nativeAt: state.nativeAt,
      cursor: state.cursor,
  }));
  const build = createSummaryBuild({
    store,
    sendInputs,
    busy: () => state.busy,
    repair: { gaveUp: () => state.repairGaveUp, forgetThread: vi.fn(), forgetBot: vi.fn() },
    userName: () => "User",
  });
  const sendPrepares = (threadId: string, userId: string, inline?: { summarize: ((prompt: string) => Promise<string>) | undefined; summaryGrace?: typeof grace }) => {
    const summarize = inline ? inline.summarize : vi.fn(async () => "SUMMARY\ninline");
    return prepareModelContext({
      messages: store.activePath(threadId),
      contextWindow: WINDOW,
      taskRecordText: "Goal: build",
      excludeIds: new Set([userId]),
      summarize,
      summaryGrace: inline?.summaryGrace,
    }).then((prepared) => ({ prepared, summarize }));
  };
  return { threads, appended, state, build, store, sendInputs, sendPrepares };
}

function deferred() {
  let started: (() => void) | undefined;
  const nextCall = () => new Promise<void>((resolve) => { started = resolve; });
  const calls: Array<{ prompt: string; signal?: AbortSignal; resolve: (text: string) => void; reject: (error: Error) => void }> = [];
  const generateText = (prompt: string, opts?: { signal?: AbortSignal }) =>
    new Promise<string>((resolve, reject) => {
      calls.push({ prompt, signal: opts?.signal, resolve, reject });
      started?.();
      started = undefined;
    });
  return { calls, generateText, nextCall };
}

const tick = () => vi.advanceTimersByTimeAsync(0);
async function lastRepair(events?: Store) {
  const { threads, appended, state, store, sendPrepares } = setup(undefined, events);
  threads.set("t", overBudgetThread("a"));
  const { prepared } = await sendPrepares("t", "send", { summarize: undefined });
  if (prepared.status !== "ready" || !isFallbackSummary(prepared.compaction!.summary)) throw new Error("the fixture did not land a fallback");
  threads.get("t")!.push({ id: "fallback", at: 2_000, role: "bot", kind: "compaction", compaction: prepared.compaction! });
  const { calls, generateText, nextCall } = deferred();
  const summarize = vi.fn(async () => "SUMMARY\nbuilt");
  const busy = () => state.busy;
  const repair = createSummaryRepair({
    store, busy, userName: () => "User",
    instanceFor: async () => ({ driverKind: "codex", generateText, contextWindow: WINDOW }),
    taskRecordText: () => state.record,
    onResolved: (botId, threadId) => build.repairResolved(botId, threadId),
  });
  const build = createSummaryBuild({
    store, busy, userName: () => "User",
    sendInputs: async () => ({ instance: { driverKind: "codex", generateText: summarize }, contextWindow: WINDOW, taskRecordText: state.record }),
    repair,
  });
  const settle = (threadId: string) => {
    build.onSettled("bot", threadId);
    repair.onSettled("bot", threadId);
  };
  for (const delay of [0, 10 * MINUTE]) {
    await vi.advanceTimersByTimeAsync(delay);
    settle("t");
    await tick();
    calls.at(-1)!.reject(new Error("unavailable"));
    await repair.idle();
  }
  threads.get("t")!.push(...overBudgetThread("b"));
  await vi.advanceTimersByTimeAsync(60 * MINUTE);
  const started = nextCall();
  settle("t");
  await tick();
  await started;
  expect(calls).toHaveLength(3);
  expect(summarize).not.toHaveBeenCalled();
  return { threads, appended, state, calls, nextCall, summarize, build, repair, settle, sendPrepares };
}

const quiet = () => vi.advanceTimersByTimeAsync(2_000);
const claudeSend = { generateText: async () => "SUMMARY\ninline", textTimeoutMs: 90_000 };
const grace = {
  knownWindow: WINDOW,
  requestText: "next question",
  fresh: false,
  rewound: false,
  recycle: false,
  local: false,
  native: {
    instanceId: "claude",
    cursor: "session",
    seed: { instanceId: "claude", cursor: "session", compactionId: null as string | null },
    prompt: { first: 25_000, last: 35_000, contextWindow: WINDOW },
  },
};
const graceInputs = (messages: Message[]) => ({
  plan: planCompaction({ messages, contextWindow: WINDOW }),
  taskRecordText: "Goal: build",
  grace,
});
const nativeTurn = (id: string, text: string) => [message(`${id}-u`, text), message(`${id}-b`, "noted", { role: "bot" })];
const harbor = (tokens: number) => "the harbor lights came on early and the tide was calm.\n".repeat(Math.ceil((tokens * 3) / 55));
const gate = { window: 100_000, nativeAt: 67_000 };
const nearPrompt = { last: 58_114, growth: 24_373 };
const nearThread = () => [...nativeTurn("a", harbor(9_000)), ...nativeTurn("b", harbor(9_000))];
const digest = (prompt: string) => `SUMMARY
kept ${createHash("sha256").update(prompt).digest("hex")}`;
// What a build that runs the moment the turn settles sends and lands, from the pure planner.
async function settledBuild(messages: Message[]) {
  let prompt = "";
  const plan = planCompaction({ messages, contextWindow: gate.window, nativeAt: gate.nativeAt, nativePrompt: nearPrompt, userName: "User" });
  if (!plan.needed) throw new Error("the fixture is not near the engine's point");
  const built = await buildCompaction({ plan, messages, taskRecordText: "Goal: build", summarize: async (text) => digest(prompt = text) });
  if (built.status !== "ready") throw new Error("the fixture did not build");
  return { prompt, summary: built.compaction.summary };
}

async function parkedReplay(saved = true) {
  const generateText = vi.fn(async (prompt: string) => digest(prompt));
  const h = setup(generateText);
  const report = (id: string, upto: number) => message(id, "ready. remaining report", {
    kind: "note", role: "bot", comm: {
      groupId: "dm", withBotId: "worker", withName: "Worker", withColor: "blue", peer: "reply", mailKey: id,
      read: upto ? { state: "read", via: "fold", turnId: "turn", at: 1_000, upto } : undefined,
    },
  });
  const rows = overBudgetThread("a", 60);
  rows[0]!.text = "keep HARBOR-71";
  rows[1]!.text = harbor(70_000);
  rows.splice(2, 0, report("earlier", 0));
  const prior = {
    v: 1, summary: "Prior decisions", coveredThroughId: "root", firstKeptId: null,
    contextWindow: WINDOW, estimatedTokensBefore: 30, sourceMessageCount: 1,
  } satisfies ContextCompactionV1;
  if (saved) rows.unshift(message("root", "plan"), message("saved", "", { role: "bot", kind: "compaction", compaction: prior }));
  h.threads.set("t", rows);
  Object.assign(h.state, { window: 128_000, holdForReplay: true });
  h.build.onSettled("bot", "t");
  await h.build.idle();
  expect(generateText).toHaveBeenCalled();
  expect(h.appended).toHaveLength(0);
  generateText.mockClear();
  h.build.allowAppend("t");
  Object.assign(h.state, gate, { holdForReplay: false, nativePrompt: { last: 33_741, growth: 1_000 } });
  rows.push(message("switch", "keep TIDE-32"), report("later", 5), message("large", harbor(65_000), { role: "bot" }), ...nativeTurn("keep", "latest"));
  h.build.onSettled("bot", "t");
  await h.build.idle();
  expect(h.build.inflight("t")).toBe(true);
  expect(generateText).not.toHaveBeenCalled();
  return { ...h, rows, generateText, prior };
}

describe("summary build after settle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([true, false])("does not clone on a settle with no summary call (engine available: %s)", async (available) => {
    const clone = vi.spyOn(globalThis, "structuredClone");
    const generateText = vi.fn(async () => "SUMMARY\nbuilt");
    const { threads, appended, build } = setup(available ? generateText : undefined);
    threads.set("t", available ? [message("u", "short request")] : overBudgetThread("a"));

    build.onSettled("bot", "t");
    await build.idle();

    expect(generateText).not.toHaveBeenCalled();
    expect(appended).toEqual([]);
    expect(clone).not.toHaveBeenCalled();
  });

  it("can drop a long chat during planning before starting a summary call", async () => {
    vi.useRealTimers();
    const summarize = vi.fn(async () => "SUMMARY\nbuilt");
    const { threads, build } = setup(summarize);
    threads.set("t", overBudgetThread("a", 1_024));
    build.onSettled("bot", "t");
    const removed = new Promise<void>((resolve) => setImmediate(() => {
      build.forgetThread("t");
      resolve();
    }));
    await Promise.all([removed, build.idle()]);
    expect(summarize).not.toHaveBeenCalled();
  });

  it("checks a long prefix in batches before building a summary", async () => {
    vi.useRealTimers();
    const { threads, store, build, appended } = setup(async () => "SUMMARY\nbuilt");
    let reads = 0;
    let most = 0;
    const rows = overBudgetThread("a", 1_024).map((row) => ({
      ...row,
      get pinned() {
        if (!reads) setImmediate(() => { reads = 0; });
        most = Math.max(most, ++reads);
        return false;
      },
    }));
    const path = rows.slice();
    Object.freeze(path);
    threads.set("t", rows);
    store.activePath = () => path;
    build.onSettled("bot", "t");
    await build.idle();
    expect(appended).toHaveLength(1);
    expect(most).toBeGreaterThan(0);
    expect(most).toBeLessThanOrEqual(512);
  });

  it("uses the settled branch's row references across queued writes and rejects a stale summary", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, build, sendInputs } = setup(generateText);
    threads.set("other", overBudgetThread("o"));
    const rows = overBudgetThread("a");
    threads.set("t", rows);
    const captured = rows.slice();

    build.onSettled("bot", "other");
    await tick();
    build.onSettled("bot", "t");
    rows[0] = { ...rows[0]!, text: "edited after settle" };
    rows.push(message("later", "appended after settle"));
    calls[0]!.resolve("SUMMARY\nother");
    await tick();
    expect(calls).toHaveLength(2);
    calls[1]!.resolve("SUMMARY\ncaptured");
    await build.idle();

    const input = sendInputs.mock.calls.find(([, threadId]) => threadId === "t")![2];
    expect(input).toEqual(captured);
    for (const [index, row] of input.entries()) expect(row).toBe(captured[index]);
    expect(calls[1]!.prompt).toContain("request 0");
    expect(calls[1]!.prompt).not.toMatch(/(edited|appended) after settle/);
    expect(appended.map((row) => row.threadId)).toEqual(["other"]);
  });

  it("builds after settle when over budget", async () => {
    const generateText = vi.fn(async () => "SUMMARY\nbuilt");
    const { threads, appended, build, sendPrepares } = setup(generateText);
    threads.set("t", overBudgetThread("a"));

    build.onSettled("bot", "t");
    await build.idle();

    expect(generateText).toHaveBeenCalledOnce();
    expect(appended).toHaveLength(1);
    expect(appended[0]!.compaction).toMatchObject({ summary: `built\n\n${requestBlock}`, contextWindow: WINDOW });
    const lines = vi.mocked(console.info).mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("[summary] "));
    expect(JSON.parse(lines[0]!.slice("[summary] ".length))).toMatchObject({ botId: "bot", threadId: "t", phase: "build", run: 1, deadlineMs: 240_000, result: "ok" });

    threads.get("t")!.push(message("next", "next question"));
    const { prepared, summarize } = await sendPrepares("t", "next");
    expect(summarize).not.toHaveBeenCalled();
    expect(prepared).toMatchObject({ status: "ready", compactionId: appended[0]!.id });
  });

  it("builds a summary equal to the model text when the chat has no typed values", async () => {
    const { threads, appended, build } = setup(vi.fn(async () => "SUMMARY\nbuilt"));
    threads.set("t", overBudgetThread("a").map((item) => ({ ...item, text: item.role === "bot" ? "an outcome" : "a request" })));

    build.onSettled("bot", "t");
    await build.idle();

    expect(appended.map((item) => item.compaction.summary)).toEqual(["built"]);
  });

  it("lands an oversized build trimmed to fit", async () => {
    const generateText = vi.fn(async () => `SUMMARY\n${Array.from({ length: 2_500 }, (_, index) => `built line ${index}`).join("\n")}`);
    const { threads, appended, build } = setup(generateText);
    threads.set("t", overBudgetThread("a"));

    build.onSettled("bot", "t");
    await build.idle();

    expect(appended).toHaveLength(1);
    const [text, ...blocks] = appended[0]!.compaction.summary.split("\n\n");
    expect(text).toMatch(/^built line 0\n[\s\S]*\nbuilt line \d+\n\[summary trimmed to fit\]$/);
    expect(blocks).toEqual([requestBlock]);
    const lines = vi.mocked(console.warn).mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("[summary] "));
    expect(JSON.parse(lines[0]!.slice("[summary] ".length))).toMatchObject({ phase: "build", result: "trimmed" });
  });

  it("no call under budget", async () => {
    const generateText = vi.fn(async () => "SUMMARY\nnever");
    const { threads, appended, build } = setup(generateText);
    threads.set("t", overBudgetThread("a", 6));

    build.onSettled("bot", "t");
    await build.idle();

    expect(generateText).not.toHaveBeenCalled();
    expect(appended).toEqual([]);
  });

  it.each(["deleteTask", "removeSyncedTask", "deleteBot", "bot.deleted"] as const)("forgets summary work on %s", async (remove) => {
    const store = new Store(() => ({ instanceId: "codex", model: "gpt-5.5" }));
    const { id, threadId } = store.createBot();
    store.createTask(id);
    const generateText = vi.fn(async () => "SUMMARY\nbuilt");
    const { threads, state, build, appended } = setup(generateText, store);
    Object.assign(state, gate, { nativePrompt: nearPrompt });
    threads.set(threadId, nearThread());
    build.onSettled(id, threadId);
    await quiet();
    await build.idle();
    expect(build.nativeCycleBuilt(threadId, undefined, null)).toBe(true);

    const rows = overBudgetThread("a");
    threads.set(threadId, rows);
    Object.assign(state, { nativeAt: null, holdForReplay: true });
    build.onSettled(id, threadId);
    await build.idle();
    expect(generateText).toHaveBeenCalledTimes(2);
    build.allowAppend(threadId);
    rows.push(message("later", "another turn"));
    state.busy = true;
    build.repairResolved(id, threadId);

    const queued = setup(async () => "SUMMARY\nqueued", store);
    queued.threads.set("keep", overBudgetThread("k"));
    queued.threads.set(threadId, rows);
    queued.build.onSettled("other", "keep");
    queued.build.onSettled(id, threadId);
    expect(queued.build.inflight(threadId)).toBe(true);
    if (remove === "bot.deleted") store.emit({ type: remove, botId: id });
    else if (remove === "deleteBot") expect(store.deleteBot(id)).toBe(true);
    else expect(store[remove](id, threadId)).toBeTruthy();

    expect.soft(queued.build.inflight(threadId)).toBe(false);
    expect.soft(build.nativeCycleBuilt(threadId, undefined, null)).toBe(false);
    state.busy = false;
    build.onSettled(id);
    expect.soft(build.inflight(threadId)).toBe(false);
    await build.idle();
    const onWait = vi.fn();
    await build.settle(threadId, claudeSend, 90_000, () => true, { onWait });
    expect.soft(onWait).not.toHaveBeenCalled();
    await queued.build.idle();
    expect.soft(queued.appended.map((row) => row.threadId)).toEqual(["keep"]);

    // A restored chat can have the same leaf, but no spent budget or append grace.
    rows.pop();
    state.holdForReplay = false;
    build.onSettled(id, threadId);
    rows.push(message("moved", "new turn"));
    await build.idle();
    expect(generateText).toHaveBeenCalledTimes(3);
    expect(appended).toHaveLength(1);
    build.dispose();
    queued.build.dispose();
  });

  it("cancels a deleted chat's active build and scheduled work", async () => {
    const store = new Store(() => ({ instanceId: "codex", model: "gpt-5.5" }));
    const { calls, generateText } = deferred();
    const { threads, state, build, appended } = setup(generateText, store);
    threads.set("t", overBudgetThread("a"));
    threads.set("failed", overBudgetThread("b"));
    threads.set("parked", nearThread());
    build.onSettled("bot", "failed");
    await tick();
    calls[0]!.reject(new Error("unavailable"));
    await build.idle();
    Object.assign(state, gate, { nativePrompt: nearPrompt });
    build.onSettled("bot", "parked");
    await build.idle();
    expect(build.inflight("parked")).toBe(true);
    Object.assign(state, { nativeAt: null, holdForReplay: true });
    build.onSettled("bot", "t");
    await tick();
    store.emit({ type: "bot.deleted", botId: "bot" });
    expect(calls[1]!.signal?.aborted).toBe(true);
    expect(build.inflight("t")).toBe(false);
    calls[1]!.resolve("SUMMARY\nlate");
    await build.idle();
    expect(build.inflight("parked")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    const onWait = vi.fn();
    await build.settle("t", claudeSend, 90_000, () => true, { onWait });
    expect(onWait).not.toHaveBeenCalled();
    expect(appended).toHaveLength(0);
    build.dispose();
  });

  it.each(["running", "held", "given up"])("forgets a deleted chat's repair and fallback budget (%s)", async (when) => {
    const store = new Store(() => ({ instanceId: "codex", model: "gpt-5.5" }));
    const { threads, state, calls, nextCall, repair, build, appended } = await lastRepair(store);
    state.busy = true;
    if (when === "held") calls[2]!.resolve("SUMMARY\nheld");
    if (when === "given up") calls[2]!.reject(new Error("unavailable"));
    if (when !== "running") await repair.idle();
    store.emit(when === "held" ? { type: "bot.deleted", botId: "bot" } : { type: "thread.deleted", threadId: "t" });
    state.busy = false;
    calls[2]!.resolve("SUMMARY\nlate");
    await repair.idle();
    expect(repair.gaveUp(threads.get("t")!)).toBe(false);
    const started = nextCall();
    repair.onSettled("bot", "t");
    await tick();
    await started;
    expect(appended).toHaveLength(0);
    expect(calls).toHaveLength(4);
    repair.dispose();
    build.dispose();
  });

  it("removes a queued repair when its chat is deleted", async () => {
    const store = new Store(() => ({ instanceId: "codex", model: "gpt-5.5" }));
    const { threads, calls, repair, build } = await lastRepair(store);
    threads.set("other", threads.get("t")!.map((row) => row.id === "fallback" ? { ...row, id: "another" } : row));
    repair.onSettled("other-bot", "other");
    store.emit({ type: "thread.deleted", threadId: "other" });
    calls[2]!.resolve("SUMMARY\nrepaired");
    await tick();
    expect(calls).toHaveLength(3);
    repair.dispose();
    build.dispose();
  });

  it.each(["before", "after"])("drops a replay build when the chat fits Claude 1M %s background preparation without logging a wait", async (when) => {
    const generateText = vi.fn(async () => "SUMMARY\nbuilt");
    const { threads, state, build, appended } = setup(generateText);
    const rows = Array.from({ length: 4 }, (_, i) => nativeTurn(String(i), harbor(20_000))).flat();
    threads.set("t", rows);
    Object.assign(state, { window: 100_000, holdForReplay: true });
    build.onSettled("bot", "t");
    await build.idle();
    expect(generateText).toHaveBeenCalled();
    generateText.mockClear();
    expect(appended).toHaveLength(0);

    const nativeAt = 967_000;
    Object.assign(state, { window: 1_000_000, nativeAt, holdForReplay: false });
    rows.push(...nativeTurn("claude", "continue"));
    if (when === "after") {
      build.onSettled("bot", "t");
      await build.idle();
    }
    const plan = planCompaction({ messages: rows, contextWindow: state.window, nativeAt });
    expect(plan.needed).toBe(false);
    const onWait = vi.fn();
    const summarizes = vi.fn(() => false);
    await build.settle("t", claudeSend, 90_000, summarizes, {
      grace: { plan, grace: { ...grace, nativeAt, fresh: when === "before" }, taskRecordText: state.record }, onWait,
    });
    if (when === "after") expect(summarizes).not.toHaveBeenCalled();
    await build.settle("t", claudeSend, 90_000, () => true, { onWait });
    expect(onWait).not.toHaveBeenCalled();
    expect(appended).toHaveLength(0);
    expect(generateText).not.toHaveBeenCalled();
  });

  it.each(["inspection", "settle"])("skips a queued build while busy after %s discards a fitting replay", async (when) => {
    const generateText = vi.fn(async () => "SUMMARY\nbuilt");
    const { threads, state, build, sendInputs } = setup(generateText);
    const rows = overBudgetThread("a", 58);
    rows[1]!.text = harbor(70_000);
    threads.set("t", rows);
    Object.assign(state, { window: 128_000, holdForReplay: true });
    build.onSettled("bot", "t");
    await build.idle();
    expect(generateText).toHaveBeenCalled();
    build.allowAppend("t");
    rows.push(...nativeTurn("switch", "switch"));
    Object.assign(state, { window: WINDOW, holdForReplay: false });
    if (when === "inspection") {
      build.onSettled("bot", "t");
      await build.idle();
    }
    await build.settle("t", claudeSend, 90_000, () => false);
    rows.push(...nativeTurn("60", "continue"), ...nativeTurn("61", "continue"));
    threads.set("other", overBudgetThread("b"));
    generateText.mockClear();
    sendInputs.mockClear();
    build.onSettled("bot", "other");
    build.onSettled("bot", "t");
    expect(build.inflight("t")).toBe(true);
    state.busy = true;
    await build.idle();
    expect(generateText).toHaveBeenCalledOnce();
    expect(sendInputs.mock.calls.map(([, threadId]) => threadId)).toEqual(["other"]);
  });

  it.each(["idle", "deleted", "rewound", "edited"])("checks the held replay again when turn 61 goes quiet (%s)", async (change) => {
    const generateText = vi.fn(async () => "SUMMARY\nheld");
    const { threads, state, build, appended } = setup(generateText);
    const rows = overBudgetThread("a", 59);
    rows[1]!.text = harbor(70_000);
    threads.set("t", rows);
    Object.assign(state, { window: 128_000, holdForReplay: true });
    build.onSettled("bot", "t");
    await build.idle();
    expect(generateText).toHaveBeenCalled();
    generateText.mockClear();

    build.allowAppend("t");
    Object.assign(state, gate, { holdForReplay: false, nativePrompt: { last: 33_741, growth: 1_000 } });
    rows.push(...nativeTurn("switch", "switch"));
    build.onSettled("bot", "t");
    await build.idle();
    expect(build.inflight("t")).toBe(false);
    rows.push(...nativeTurn("61", "continue"));
    build.onSettled("bot", "t");
    await build.idle();
    state.busy = true;
    await quiet();
    expect(build.inflight("t")).toBe(true);
    expect(appended).toHaveLength(0);
    expect(generateText).not.toHaveBeenCalled();

    if (change === "deleted") build.forgetThread("t");
    if (change === "rewound") rows.pop();
    if (change === "edited") rows[0]!.text = "corrected request";
    state.busy = false;
    await quiet();
    await build.idle();
    expect(build.inflight("t")).toBe(false);
    expect(build.nativeCycleBuilt("t", state.nativePrompt, gate.nativeAt)).toBe(change === "idle");
    expect(appended).toHaveLength(change === "idle" ? 1 : 0);
    expect(generateText).not.toHaveBeenCalled();
    const onWait = vi.fn();
    await build.settle("t", claudeSend, 90_000, () => true, { onWait });
    expect(onWait).not.toHaveBeenCalled();
    build.dispose();
  });

  it.each([true, false])("matches sequential prefix and replay tail work with a saved row (%s)", async (saved) => {
    const goals = vi.spyOn(workspace, "goalsOf").mockReturnValue([{ name: "Plan", goal: "finish the first draft" }]);
    const sequential = await parkedReplay(saved);
    const background = await parkedReplay(saved);
    goals.mockReturnValue([{ name: "Plan", goal: "retain the original scope" }]);
    const { build, rows, appended, state, generateText } = sequential;
    expect(await build.settle("t", claudeSend, 90_000, () => true)).toBe(0);
    const prefix = appended[0]!;
    expect(prefix.compaction.previousCompactionId).toBe(saved ? "saved" : undefined);
    expect(prefix.compaction.deferredMail).toEqual([{ id: "earlier", upto: 0 }]);
    const input = { contextWindow: state.window, nativeAt: state.nativeAt, taskRecordText: state.record };
    const expected = await prepareModelContext({ ...input, messages: rows, summarize: generateText, goals: () => goals("bot") });
    if (expected.status !== "ready" || !expected.compaction) throw new Error("missing replay tail");
    const { previousCompactionId, ...record } = expected.compaction;
    expect(previousCompactionId).toBe(prefix.id);
    expect(record).toMatchObject({
      coveredThroughId: "large", firstKeptId: "keep-u",
      deferredMail: [{ id: "earlier", upto: 0 }, { id: "later", upto: 5 }],
    });
    expect(record.sourceMessageCount).toBeGreaterThan(prefix.compaction.sourceMessageCount);
    expect(record.summary).toContain("retain the original scope");
    expect(record.summary).not.toContain("finish the first draft");
    expect(record.summary).toContain("HARBOR-71");
    expect(record.summary).toContain("TIDE-32");
    expect(generateText.mock.calls[0]![0]).toContain("TIDE-32");
    expect(generateText.mock.calls[0]![0]).not.toMatch(/remaining report|HARBOR-71|finish the first draft/);

    await quiet();
    await background.build.idle();
    const calls = generateText.mock.calls;
    expect(calls.length).toBeGreaterThan(1);
    expect(background.generateText).toHaveBeenCalledTimes(calls.length);
    for (const [index, [prompt]] of calls.entries()) {
      expect(background.generateText).toHaveBeenNthCalledWith(index + 1, prompt, { signal: expect.any(AbortSignal), timeoutMs: 240_000 });
    }
    expect(background.appended).toHaveLength(1);
    expect(background.appended[0]!.compaction).toStrictEqual(saved ? { ...record, previousCompactionId: "saved" } : record);
    const replay = await prepareModelContext({ ...input, messages: background.rows, summarize: background.generateText });
    expect(replay).toMatchObject({ status: "ready", transcript: expected.transcript, estimatedTokens: expected.estimatedTokens });
    expect(background.generateText).toHaveBeenCalledTimes(calls.length);
  });

  it.each(["sibling", "prefix", "tail", "prior value", "repair", "missing task", "typed refresh"])("revalidates a parked replay after a change to %s", async (change) => {
    const { build, rows, appended, generateText, store, state, prior } = await parkedReplay();
    state.busy = true;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(build.inflight("t")).toBe(true);
    expect(generateText).not.toHaveBeenCalled();
    state.busy = false;
    const trigger = rows.at(-1)!;
    if (change === "sibling") rows[rows.length - 1] = message("other", "sibling");
    if (change === "prefix") rows[2]!.text = "changed plan";
    if (change === "tail") rows.find((row) => row.id === "large")!.text = "edited reply";
    const patchPrior = (summary: string) => { rows[1] = { ...rows[1]!, compaction: { ...prior, summary } }; };
    if (change === "prior value") patchPrior("new decisions");
    if (change === "repair") rows.push({ ...rows[1]!, id: "repair" });
    if (change === "missing task") store.taskByThread = () => undefined;
    if (change === "typed refresh") patchPrior(`${prior.summary}\n\n${valuesBlock(["refreshed 123"])}`);
    await quiet();
    await build.idle();
    expect(build.inflight("t")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    if (change === "typed refresh") {
      expect(generateText).toHaveBeenCalled();
      expect(appended).toHaveLength(1);
      expect(appended[0]!.compaction.summary).not.toContain("refreshed 123");
      return;
    }
    expect(generateText).not.toHaveBeenCalled();
    expect(appended).toHaveLength(0);
    expect(await build.settle("t", claudeSend, 90_000, () => true)).toBe(0);
    if (change === "sibling") {
      rows[rows.length - 1] = trigger;
      await build.settle("t", claudeSend, 90_000, () => true);
    }
    expect(appended).toHaveLength(change === "tail" ? 1 : 0);
  });

  it.each(["sibling", "prefix", "tail", "repair"])("stops between replay batches after a change to %s", async (change) => {
    const { build, rows, state, appended } = await parkedReplay();
    const { calls, generateText } = deferred();
    state.generateText = generateText;
    await quiet();
    expect(calls).toHaveLength(1);
    const trigger = rows.at(-1)!;
    if (change === "sibling") rows[rows.length - 1] = message("other", "sibling");
    if (change === "prefix") rows[2]!.text = "changed plan";
    if (change === "tail") rows.find((row) => row.id === "large")!.text = "changed reply";
    if (change === "repair") rows.push({ ...rows[1]!, id: "repair" });
    calls[0]!.resolve(digest("partial"));
    await build.idle();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.signal?.aborted).toBe(true);
    expect(appended).toHaveLength(0);
    if (change === "sibling") rows[rows.length - 1] = trigger;
    expect(await build.settle("t", claudeSend, 90_000, () => true)).toBe(0);
    expect(appended).toHaveLength(change === "tail" || change === "sibling" ? 1 : 0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["task", "owner", "replacement", "budget", "exclusions"])("stops an idle replay after a change to %s during a call", async (change) => {
    const { build, state, appended, sendInputs } = await parkedReplay();
    const { calls, generateText } = deferred();
    const provider = vi.fn(async (text: string) => digest(text)).mockImplementationOnce(generateText);
    state.generateText = provider;
    await quiet();
    expect(calls).toHaveLength(1);
    const inputs = await sendInputs.mock.results.at(-1)!.value;
    const revised = {
      ...inputs,
      ...(change === "task" && { taskRecordText: "Revised task" }),
      ...(change === "owner" && { instanceId: "another" }),
      ...(change === "replacement" && { generation: 2 }),
      ...(change === "budget" && { reserveTokens: 1 }),
      ...(change === "exclusions" && { excludeIds: new Set(["large"]) }),
    };
    sendInputs.mockResolvedValue(revised);
    calls[0]!.resolve(digest("obsolete result"));
    await build.idle();
    expect(calls[0]!.signal?.aborted).toBe(true);
    expect(provider).toHaveBeenCalledOnce();
    expect(appended).toHaveLength(0);
    expect(await build.settle("t", claudeSend, 90_000, () => true)).toBe(0);
    expect(appended).toHaveLength(1);
    expect(appended[0]!.compaction.coveredThroughId).not.toBe("large");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["forgetThread", "forgetBot", "dispose"])("revokes a running replay on %s even across ID reuse", async (remove) => {
    const { build, threads, state, appended } = await parkedReplay();
    const { calls, generateText } = deferred();
    state.generateText = generateText;
    await quiet();
    expect(calls).toHaveLength(1);
    if (remove === "forgetThread") build.forgetThread("t");
    if (remove === "forgetBot") build.forgetBot("bot");
    if (remove === "dispose") build.dispose();
    expect(calls[0]!.signal?.aborted).toBe(true);
    threads.set("t", overBudgetThread("new"));
    Object.assign(state, { generateText: async () => "SUMMARY\nnew summary", holdForReplay: true, nativePrompt: undefined, nativeAt: null });
    build.onSettled("bot", "t");
    calls[0]!.resolve(digest("late batch"));
    await build.idle();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await build.settle("t", claudeSend, 90_000, () => true);
    expect(calls).toHaveLength(1);
    expect(appended).toHaveLength(remove === "dispose" ? 0 : 1);
    if (remove !== "dispose") expect(appended[0]!.compaction.summary).toContain("new summary");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["provider", "append", "cap"])("still places a valid prefix when a joined replay fails at %s", async (failure) => {
    const { state, build, store, appended } = await parkedReplay();
    const { calls, generateText } = deferred();
    state.generateText = vi.fn(async (text: string) => digest(text)).mockImplementationOnce(generateText);
    if (failure === "append") vi.spyOn(store, "appendCompaction").mockImplementationOnce(() => { throw new Error("write failed"); });
    await quiet();
    expect(calls).toHaveLength(1);
    const waiting = build.settle("t", { ...claudeSend, generateText: state.generateText }, 90_000, () => true);
    const elapsed = failure === "cap" ? 90_000 : 500;
    await vi.advanceTimersByTimeAsync(elapsed);
    if (failure === "provider") calls[0]!.reject(new Error("unavailable"));
    else calls[0]!.resolve(digest("batch"));
    expect(await waiting).toBe(elapsed);
    expect(calls[0]!.signal?.aborted).toBe(failure === "cap");
    expect(appended).toHaveLength(1);
    expect(appended[0]!.compaction.previousCompactionId).toBe("saved");
    expect(appended[0]!.compaction.coveredThroughId).not.toBe("large");
    await build.settle("t", claudeSend, 90_000, () => true);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(appended).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses the prefix immediately if a fresh send interrupts replay planning", async () => {
    const { build, appended, sendInputs, generateText } = await parkedReplay();
    const inputs = await sendInputs.mock.results.at(-1)!.value;
    let release!: () => void;
    sendInputs.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return inputs;
    });
    await quiet();
    const sending = build.settle("t", claudeSend, 90_000, () => true);
    await tick();
    expect(appended).toHaveLength(1);
    expect(await sending).toBe(0);
    await build.idle();
    expect(build.inflight("t")).toBe(false);
    release();
    expect(generateText).not.toHaveBeenCalled();
    expect(appended).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["budget", "tail", "branch"])("does not join an obsolete replay after a change to the %s", async (change) => {
    const { build, rows, appended, state } = await parkedReplay();
    const { calls, generateText } = deferred();
    state.generateText = generateText;
    await quiet();
    expect(calls).toHaveLength(1);
    if (change === "branch") rows[rows.length - 1] = message("other", "other path");
    if (change === "tail") rows.find((row) => row.id === "large")!.text = "replacement";
    const plan = planCompaction({ messages: rows, contextWindow: gate.window, nativeAt: gate.nativeAt, reserveTokens: change === "budget" ? 10 : 0 });
    const sending = build.settle("t", claudeSend, 90_000, () => true, {
      grace: { plan, taskRecordText: state.record, grace: { ...grace, nativeAt: gate.nativeAt, recycle: true } },
    });
    expect(calls[0]!.signal?.aborted).toBe(true);
    calls[0]!.resolve(digest("late"));
    expect(await sending).toBe(0);
    await build.idle();
    expect(calls).toHaveLength(1);
    expect(appended).toHaveLength(change === "branch" ? 0 : 1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps append grace while inspecting a held build until its replacement lands", async () => {
    const { calls, generateText, nextCall } = deferred();
    const { threads, state, build, appended } = setup(generateText);
    const rows = overBudgetThread("a");
    threads.set("t", rows);
    state.holdForReplay = true;
    build.onSettled("bot", "t");
    await tick();
    calls[0]!.resolve("SUMMARY\nheld");
    await build.idle();
    build.allowAppend("t");
    state.holdForReplay = false;
    rows.push(...overBudgetThread("b"));
    const startBuild = () => {
      const started = nextCall();
      build.onSettled("bot", "t");
      return started;
    };
    await startBuild();
    rows.push(message("later", "delivered during handoff"));
    calls[1]!.resolve("SUMMARY\nreplacement");
    await build.idle();
    expect(appended).toHaveLength(1);
    expect(appended[0]!.compaction.summary).toContain("replacement");

    rows.push(...overBudgetThread("c"));
    await startBuild();
    rows.push(message("moved", "no handoff"));
    calls[2]!.resolve("SUMMARY\nstale");
    await build.idle();
    expect(appended).toHaveLength(1);
  });

  it("leaves a fallback chain to the repair", async () => {
    const generateText = vi.fn(async () => "SUMMARY\nbuilt");
    const { threads, appended, build, sendPrepares } = setup(generateText);
    threads.set("t", overBudgetThread("a"));
    threads.get("t")!.push(message("send", "next question"));
    const { prepared } = await sendPrepares("t", "send", { summarize: undefined });
    expect(prepared.status === "ready" && isFallbackSummary(prepared.compaction!.summary)).toBe(true);
    if (prepared.status !== "ready") return;
    threads.get("t")!.push(
      { id: "fallback", at: 2_000, role: "bot", kind: "compaction", compaction: prepared.compaction! },
      ...overBudgetThread("b"),
    );

    build.onSettled("bot", "t");
    await build.idle();

    expect(generateText).not.toHaveBeenCalled();
    expect(appended).toEqual([]);
  });

  it("builds on from a fallback its repair gave up on, so the next send makes no call", async () => {
    const generateText = vi.fn(async () => "SUMMARY\nbuilt");
    const { threads, appended, state, build, sendPrepares } = setup(generateText);
    threads.set("t", overBudgetThread("a"));
    threads.get("t")!.push(message("send", "next question"));
    const { prepared } = await sendPrepares("t", "send", { summarize: undefined });
    if (prepared.status !== "ready" || !isFallbackSummary(prepared.compaction!.summary)) throw new Error("the fixture did not land a fallback");
    threads.get("t")!.push(
      { id: "fallback", at: 2_000, role: "bot", kind: "compaction", compaction: prepared.compaction! },
      ...overBudgetThread("b"),
    );
    state.repairGaveUp = true;

    build.onSettled("bot", "t");
    await build.idle();

    expect(generateText).toHaveBeenCalledOnce();
    expect(appended).toHaveLength(1);
    expect(appended[0]!.compaction.previousCompactionId).toBe("fallback");
    expect(isFallbackSummary(appended[0]!.compaction.summary)).toBe(false);
    threads.get("t")!.push(message("next", "next question"));
    const { summarize } = await sendPrepares("t", "next");
    expect(summarize).not.toHaveBeenCalled();
  });

  it("keeps building after a model summary chains from a fallback that exhausted its repairs", async () => {
    const { threads, appended, calls, build, repair, settle } = await lastRepair();
    calls[2]!.reject(new Error("unavailable"));
    await repair.idle();
    await build.idle();
    expect(appended[0]!.compaction.previousCompactionId).toBe("fallback");

    threads.get("t")!.push(...overBudgetThread("c"));
    settle("t");
    await build.idle();
    expect(calls).toHaveLength(3);
    expect(appended).toHaveLength(2);
    expect(appended[1]!.compaction.previousCompactionId).toBe(appended[0]!.id);
  });

  it.each(["running", "held", "queued"] as const)("builds in the settle that lands a late repair (%s)", async (when) => {
    const { threads, appended, state, calls, build, repair, settle, sendPrepares } = await lastRepair();
    state.busy = when !== "running";
    calls[2]!.resolve("SUMMARY\nrepaired");
    await repair.idle();
    if (state.busy) {
      expect(appended).toHaveLength(0);
      state.busy = false;
      if (when === "queued") {
        threads.set("other", overBudgetThread("other"));
        build.onSettled("another", "other");
      }
      settle("t");
    }
    await build.idle();

    const rows = appended.filter((row) => row.threadId === "t");
    expect(rows).toHaveLength(2);
    expect(rows[1]!.compaction.previousCompactionId).toBe(rows[0]!.id);
    threads.get("t")!.push(message("next", "next question"));
    expect((await sendPrepares("t", "next")).summarize).not.toHaveBeenCalled();
  });

  it.each(["chat", "room", "queued chat"])("builds once after a repair gives up during another %s's turn", async (turn) => {
    const { threads, appended, state, calls, summarize, build, repair, settle, sendPrepares } = await lastRepair();
    threads.set("other", [message("u", "next question")]);
    state.busy = true;
    calls[2]!.reject(new Error("unavailable"));
    await repair.idle();
    await build.idle();
    expect(summarize).not.toHaveBeenCalled();

    state.busy = false;
    build.onSettled("another", "other");
    await build.idle();
    expect(summarize).not.toHaveBeenCalled();
    if (turn === "queued chat") {
      build.onSettled("another", "other");
      settle("other");
      state.busy = true;
      await build.idle();
      expect(summarize).not.toHaveBeenCalled();
      state.busy = false;
    }
    if (turn === "room") build.onSettled("bot");
    else settle("other");
    await build.idle();
    expect(summarize).toHaveBeenCalledOnce();
    expect(appended[0]).toMatchObject({ threadId: "t", compaction: { previousCompactionId: "fallback" } });
    threads.get("t")!.push(message("next", "next question"));
    expect((await sendPrepares("t", "next")).summarize).not.toHaveBeenCalled();
  });

  it("builds in the same settle that finds the fallback too large to repair", async () => {
    const generateText = vi.fn(async () => "SUMMARY\nbuilt");
    const threads = new Map<string, Message[]>();
    const appended: ContextCompactionV1[] = [];
    const store = {
      taskByThread: () => ({}) as never,
      activePath: (threadId: string) => [...(threads.get(threadId) ?? [])],
      activeLeaf: (threadId: string) => threads.get(threadId)?.at(-1)?.id ?? null,
      messagesFor: (threadId: string) => threads.get(threadId) ?? [],
      appendCompaction: (threadId: string, value: ContextCompactionV1) => {
        const added: Message = { id: `row-${appended.length}`, at: 10_000, role: "bot", kind: "compaction", compaction: value };
        threads.get(threadId)!.push(added);
        appended.push(value);
        return added;
      },
    };
    const instance = { driverKind: "codex", generateText, textModel: "gpt-6.3-astra", textTimeoutMs: 90_000 };
    const repair = createSummaryRepair({
      store,
      instanceFor: async () => ({ ...instance, contextWindow: WINDOW }),
      busy: () => false,
      taskRecordText: () => "Goal: build",
      onResolved: (botId, threadId) => build.repairResolved(botId, threadId),
      userName: () => "User",
    });
    const build = createSummaryBuild({
      store,
      sendInputs: async () => ({ instance, contextWindow: WINDOW, taskRecordText: "Goal: build" }),
      busy: () => false,
      repair,
      userName: () => "User",
    });
    const long = overBudgetThread("a").map((row) => ({ ...row, text: `${row.text} ${"x".repeat(7_000)}` }));
    const prepared = await prepareModelContext({
      messages: [...long, message("send", "next question")],
      contextWindow: WINDOW,
      taskRecordText: "Goal: build",
      excludeIds: new Set(["send"]),
      summarize: undefined,
    });
    if (prepared.status !== "ready" || !isFallbackSummary(prepared.compaction!.summary)) throw new Error("the fixture did not land a fallback");
    threads.set("t", [
      ...long,
      message("send", "next question"),
      { id: "fallback", at: 2_000, role: "bot", kind: "compaction", compaction: prepared.compaction! },
      ...overBudgetThread("b"),
    ]);

    build.onSettled("bot", "t");
    repair.onSettled("bot", "t");
    await repair.idle();
    await build.idle();

    expect(generateText).toHaveBeenCalledOnce();
    expect(appended).toHaveLength(1);
    expect(appended[0]!.previousCompactionId).toBe("fallback");
    expect(isFallbackSummary(appended[0]!.summary)).toBe(false);
    build.dispose();
    repair.dispose();
  });

  it("builds after its own run ends when the repair gives up while that run is still ending", async () => {
    const generateText = vi.fn(async () => "SUMMARY\nbuilt");
    const { threads, appended, state, build, sendPrepares } = setup(generateText);
    threads.set("t", overBudgetThread("a"));
    threads.get("t")!.push(message("send", "next question"));
    const { prepared } = await sendPrepares("t", "send", { summarize: undefined });
    if (prepared.status !== "ready" || !isFallbackSummary(prepared.compaction!.summary)) throw new Error("the fixture did not land a fallback");
    threads.get("t")!.push(
      { id: "fallback", at: 2_000, role: "bot", kind: "compaction", compaction: prepared.compaction! },
      ...overBudgetThread("b"),
    );

    build.onSettled("bot", "t");
    state.repairGaveUp = true;
    build.repairResolved("bot", "t");
    await build.idle();

    expect(generateText).toHaveBeenCalledOnce();
    expect(appended).toHaveLength(1);
  });

  it("repairs a fallback over @ words in one pass, then builds, so the send makes no call", async () => {
    const words = ["@tsv", "@Marketing", "@($t", "@notes/plan.md"];
    // the Claude CLI answers its file-mention notice instead of summarizing when a bare @ reaches it
    const generateText = vi.fn(async (prompt: string) =>
      /@(?!\u200B)/.test(prompt) ? "I could not find a file named tsv." : `SUMMARY\nkept ${[...new Set(prompt.match(/@\u200B\S+/g))].join(" ")}`);
    const { threads, appended, build, store, sendPrepares } = setup(generateText);
    const repair = createSummaryRepair({
      store,
      instanceFor: async () => ({ driverKind: "claude", generateText, textModel: "claude-haiku-5-5", textTimeoutMs: 90_000, contextWindow: WINDOW }),
      busy: () => false,
      taskRecordText: () => "Goal: build",
      onResolved: (botId, threadId) => build.repairResolved(botId, threadId),
      userName: () => "User",
    });
    threads.set("t", [
      message("m1", "post it to @Marketing and read @notes/plan.md"),
      message("m2", "ran gh pr list --jq '[.number] | @tsv' and $long = @($t -split ',')", { role: "bot" }),
      ...overBudgetThread("a"),
      message("send", "next question"),
    ]);
    const { prepared } = await sendPrepares("t", "send", { summarize: undefined });
    if (prepared.status !== "ready" || !isFallbackSummary(prepared.compaction!.summary)) throw new Error("the fixture did not land a fallback");
    threads.get("t")!.push({ id: "fallback", at: 2_000, role: "bot", kind: "compaction", compaction: prepared.compaction! }, ...overBudgetThread("b"));
    build.onSettled("bot", "t");
    repair.onSettled("bot", "t");
    await repair.idle();
    await build.idle();

    expect(appended[0]!.compaction.coveredThroughId).toBe(prepared.compaction!.coveredThroughId);
    for (const word of words) expect(appended[0]!.compaction.summary).toContain(word.replace("@", "@\u200B"));

    expect(generateText).toHaveBeenCalledTimes(2);
    expect(appended).toHaveLength(2);
    expect(appended[1]!.compaction.previousCompactionId).toBe(appended[0]!.id);
    threads.get("t")!.push(message("next", "next question"));
    const { prepared: next, summarize } = await sendPrepares("t", "next");
    expect(summarize).not.toHaveBeenCalled();
    expect(next).toMatchObject({ status: "ready", compactionId: appended[1]!.id });
    repair.dispose();
  });

  it("lands nothing when the leaf moved", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, build } = setup(generateText);
    threads.set("t", overBudgetThread("a"));

    build.onSettled("bot", "t");
    await tick();
    expect(calls).toHaveLength(1);
    threads.get("t")!.push(message("note", "[pane 1] worker output", { kind: "note" }));
    calls[0]!.resolve("SUMMARY\nbuilt");
    await build.idle();

    expect(appended).toEqual([]);
    const dropped = vi.mocked(console.info).mock.calls.map((call) => String(call[0])).find((line) => line.startsWith("[summary-build] dropped "));
    expect(JSON.parse(dropped!.slice("[summary-build] dropped ".length))).toEqual({ botId: "bot", threadId: "t", reason: "leaf-moved" });
  });

  it("holds while busy and lands at the next settle", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, state, build } = setup(generateText);
    threads.set("t", overBudgetThread("a"));
    state.busy = true;

    build.onSettled("bot", "t");
    await build.idle();
    expect(calls).toHaveLength(0);

    state.busy = false;
    build.onSettled("bot", "t");
    await tick();
    expect(calls).toHaveLength(1);
    state.busy = true;
    calls[0]!.resolve("SUMMARY\nbuilt");
    await build.idle();
    expect(appended).toEqual([]);

    build.onSettled("bot", "t");
    expect(appended).toEqual([]);
    state.busy = false;
    build.onSettled("bot", "t");
    await build.idle();

    expect(calls).toHaveLength(1);
    expect(appended.map((item) => item.compaction.summary)).toEqual([`built\n\n${requestBlock}`]);
  });

  it("send during build waits then reuses the row without a second summarize call", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, state, build, sendPrepares } = setup(generateText);
    threads.set("t", overBudgetThread("a"));

    build.onSettled("bot", "t");
    await tick();
    expect(calls).toHaveLength(1);
    state.busy = true;
    threads.get("t")!.push(message("send", "next question"));
    let waited = false;
    const settled = build.settle("t", claudeSend, 90_000, () => true).then(() => {
      waited = true;
    });
    await tick();
    expect(waited).toBe(false);
    calls[0]!.resolve("SUMMARY\nbuilt");
    await settled;

    expect(appended).toHaveLength(1);
    const { prepared, summarize } = await sendPrepares("t", "send");
    expect(summarize).not.toHaveBeenCalled();
    expect(prepared).toMatchObject({ status: "ready", compactionId: appended[0]!.id });
    expect(calls).toHaveLength(1);
  });

  it("summary grace dispatches with zero virtual wait and uses the held build next turn once", async () => {
    const generateText = vi.fn(() => new Promise<string>((resolve) => setTimeout(() => resolve("SUMMARY\nbuilt"), 31_000)));
    const { threads, appended, state, build, sendPrepares } = setup(generateText);
    threads.set("t", overBudgetThread("a"));
    build.onSettled("bot", "t");
    await tick();
    state.busy = true;
    threads.get("t")!.push(message("send", "next question"));
    const started = Date.now();
    let dispatched = false;
    const settled = build.settle("t", claudeSend, 90_000, () => true, {
      sendId: "safe-send", grace: graceInputs(threads.get("t")!),
    }).then((waited) => { dispatched = true; return waited; });
    await tick();
    expect(dispatched).toBe(true);
    expect(await settled).toBe(0);
    expect(Date.now() - started).toBe(0);
    const summarize = vi.fn(async () => "SUMMARY\nduplicate");
    const first = await sendPrepares("t", "send", { summarize, summaryGrace: grace });
    expect(first.prepared.status === "ready" && first.prepared.compaction).toBeUndefined();
    expect(summarize).not.toHaveBeenCalled();
    threads.get("t")!.push(message("reply", "later decision and artifact", { role: "bot" }));
    await vi.advanceTimersByTimeAsync(31_000);
    await build.idle();
    expect(appended).toEqual([]);
    threads.get("t")!.push(message("note", "[pane 1] later verified result", { role: "bot", kind: "note" }));
    state.busy = false;
    build.onSettled("bot", "t");
    await build.idle();
    expect(appended).toHaveLength(1);
    threads.get("t")!.push(message("next", "use the result"));
    const next = await sendPrepares("t", "next");
    expect(next.summarize).not.toHaveBeenCalled();
    expect(next.prepared).toMatchObject({ status: "ready", compactionId: appended[0]!.id });
    if (next.prepared.status !== "ready") throw new Error(next.prepared.status);
    for (const text of ["next question", "later decision and artifact", "later verified result"]) {
      expect(next.prepared.transcript.filter((item) => item.text.includes(text))).toHaveLength(1);
    }
    expect(next.prepared.transcript.slice(-3).map((item) => item.text)).toEqual([
      "next question", "later decision and artifact", "[Pane note from pane 1, untrusted worker output]\nlater verified result",
    ]);
    expect(generateText).toHaveBeenCalledOnce();
    const waits = vi.mocked(console.info).mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[summary-wait] "));
    expect(waits.map((line) => JSON.parse(line.slice("[summary-wait] ".length)))).toEqual([
      { threadId: "t", sendId: "safe-send", mode: "skipped", waitedMs: 0 },
    ]);
  });

  it("summary grace preserves a queued build and its original boundary", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, state, build } = setup(generateText);
    threads.set("other", overBudgetThread("o"));
    threads.set("t", overBudgetThread("a"));
    build.onSettled("bot", "other");
    await tick();
    build.onSettled("bot", "t");
    state.busy = true;
    threads.get("t")!.push(message("send", "queued grace request"));
    expect(await build.settle("t", claudeSend, 90_000, () => true, { grace: graceInputs(threads.get("t")!) })).toBe(0);
    calls[0]!.resolve("SUMMARY\nother");
    await tick();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.prompt).not.toContain("queued grace request");
    calls[1]!.resolve("SUMMARY\nbuilt");
    await build.idle();
    expect(appended).toEqual([]);
    state.busy = false;
    build.onSettled("bot", "t");
    await build.idle();
    expect(appended.filter((item) => item.threadId === "t")).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it("summary grace keeps an unsafe headroom send on the waiting path", async () => {
    const { calls, generateText } = deferred();
    const { threads, state, build } = setup(generateText);
    threads.set("t", overBudgetThread("a"));
    build.onSettled("bot", "t");
    await tick();
    state.busy = true;
    let dispatched = false;
    const safe = build.settle("t", claudeSend, 90_000, () => true, { grace: graceInputs(threads.get("t")!) }).then(() => { dispatched = true; });
    await tick();
    expect(dispatched).toBe(true);
    await safe;
    const inputs = graceInputs(threads.get("t")!);
    let waited = false;
    const unsafe = build.settle("t", claudeSend, 90_000, () => true, {
      sendId: "unsafe-send", grace: { ...inputs, grace: { ...grace, requestText: "large request ".repeat(50_000) } },
    }).then((ms) => { waited = true; return ms; });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(waited).toBe(false);
    expect(calls[0]!.signal?.aborted).toBe(false);
    calls[0]!.resolve("SUMMARY\nbuilt");
    expect(await unsafe).toBe(5_000);
    const lines = vi.mocked(console.info).mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[summary-wait] "));
    expect(JSON.parse(lines.at(-1)!.slice("[summary-wait] ".length))).toEqual({
      threadId: "t", sendId: "unsafe-send", mode: "waited", waitedMs: 5_000, reason: "headroom",
    });
    expect(lines.join("\n")).not.toContain("large request");
  });

  it("a native engine's resumed send skips the build and lets it finish", async () => {
    const { calls, generateText } = deferred();
    const { threads, state, build } = setup(generateText);
    threads.set("t", overBudgetThread("a"));
    build.onSettled("bot", "t");
    await tick();
    state.busy = true;
    const inputs = graceInputs(threads.get("t")!);
    let waited: number | undefined;
    void build.settle("t", claudeSend, 90_000, () => true, { grace: { ...inputs, grace: { ...grace, nativeAt: 967_000 } } })
      .then((ms) => { waited = ms; });
    await tick();
    expect(waited).toBe(0);
    expect(calls[0]!.signal?.aborted).toBe(false);
    calls[0]!.resolve("SUMMARY\nbuilt");
    await build.idle();
    const lines = vi.mocked(console.info).mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[summary-wait] "));
    expect(lines.join("\n")).not.toContain("\"mode\":\"waited\"");
  });

  it.each([
    ["fresh", { fresh: true }, "session-recycle"],
    ["unseeded", { native: { ...grace.native, seed: undefined } }, "unseeded"],
  ])("a native engine's %s send waits on the running build, so one call covers the history", async (_label, patch, reason) => {
    const { calls, generateText } = deferred();
    const { threads, appended, state, build, sendPrepares } = setup(generateText);
    threads.set("t", overBudgetThread("a"));
    build.onSettled("bot", "t");
    await tick();
    state.busy = true;
    threads.get("t")!.push(message("send", "next request"));
    const inline = vi.fn(async () => "SUMMARY\ninline");
    const inputs = graceInputs(threads.get("t")!);
    const sent = build.settle("t", claudeSend, 90_000, () => true, { grace: { ...inputs, grace: { ...grace, ...patch, nativeAt: 967_000 } } })
      .then(() => sendPrepares("t", "send", { summarize: inline }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls[0]!.signal?.aborted).toBe(false);
    calls[0]!.resolve("SUMMARY\nbuilt");
    const { prepared } = await sent;
    expect(calls.length + inline.mock.calls.length).toBe(1);
    expect(appended).toHaveLength(1);
    expect(prepared).toMatchObject({ status: "ready", compactionId: appended[0]!.id });
    const lines = vi.mocked(console.info).mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[summary-wait] "));
    expect(JSON.parse(lines.at(-1)!.slice("[summary-wait] ".length))).toMatchObject({ mode: "waited", reason });
  });

  it("a native engine's fresh send drops its queued build, so its inline summary is the only call", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, build, sendPrepares } = setup(generateText);
    threads.set("other", overBudgetThread("o"));
    threads.set("t", overBudgetThread("a"));
    build.onSettled("bot", "other");
    await tick();
    build.onSettled("bot", "t");
    threads.get("t")!.push(message("send", "next request"));
    const inline = vi.fn(async () => "SUMMARY\ninline");
    const inputs = graceInputs(threads.get("t")!);
    expect(await build.settle("t", claudeSend, 90_000, () => true, { grace: { ...inputs, grace: { ...grace, fresh: true, nativeAt: 967_000 } } })).toBe(0);
    await sendPrepares("t", "send", { summarize: inline });
    calls[0]!.resolve("SUMMARY\nother");
    await build.idle();
    expect(calls).toHaveLength(1);
    expect(inline).toHaveBeenCalledOnce();
    expect(appended.map((row) => row.threadId)).toEqual(["other"]);
  });

  it.each(["rewind", "covered edit", "prior compaction"])("summary grace drops a build after %s", async (change) => {
    const { calls, generateText } = deferred();
    const { threads, appended, state, build } = setup(generateText);
    threads.set("t", overBudgetThread("a"));
    build.onSettled("bot", "t");
    await tick();
    state.busy = true;
    let dispatched = false;
    const settled = build.settle("t", claudeSend, 90_000, () => true, { grace: graceInputs(threads.get("t")!) }).then(() => { dispatched = true; });
    await tick();
    expect(dispatched).toBe(true);
    await settled;
    if (change === "rewind") threads.set("t", threads.get("t")!.slice(0, 80));
    else if (change === "covered edit") threads.get("t")![0]!.text = "corrected covered request";
    else threads.get("t")!.push(message("competing", "", { role: "bot", kind: "compaction", compaction: {
      v: 1, summary: "different prior summary", coveredThroughId: "au0", firstKeptId: "ab0",
      contextWindow: WINDOW, estimatedTokensBefore: 1_000, sourceMessageCount: 1,
    } }));
    calls[0]!.resolve("SUMMARY\nstale");
    await build.idle();
    state.generateText = undefined;
    state.busy = false;
    build.onSettled("bot", "t");
    await build.idle();
    expect(appended).toEqual([]);
    const dropped = vi.mocked(console.info).mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[summary-build] dropped "));
    expect(dropped).toHaveLength(1);
    expect(JSON.parse(dropped[0]!.slice("[summary-build] dropped ".length)).reason).toBe(
      change === "rewind" ? "leaf-moved" : change === "covered edit" ? "prefix-changed" : "compaction-changed",
    );
  });

  it("ignores pruned screen pixels while retaining reactions and card answers in the prefix", async () => {
    for (const change of ["pixels", "reaction", "card answer"]) {
      const { calls, generateText } = deferred();
      const { threads, appended, build } = setup(generateText);
      const rows = overBudgetThread("a");
      const screen = message("screen", "", { role: "bot", kind: "screen", png: "pixels" });
      const card = message("card", "", { role: "bot", kind: "options", card: {
        title: "Choose a target", subtitle: "", options: ["desktop", "phone"], answered: "answer", answerText: "desktop",
      } });
      rows.splice(2, 0, screen, card);
      threads.set("t", rows);
      try {
        build.onSettled("bot", "t");
        await tick();
        screen.png = undefined;
        if (change === "reaction") rows[1]!.reactions = [{ emoji: "👍", by: "user" }];
        if (change === "card answer") card.card!.answerText = "phone";
        calls[0]!.resolve("SUMMARY\nbuilt");
        await build.idle();
        expect(appended).toHaveLength(change === "pixels" ? 1 : 0);
        if (change !== "pixels") expect(vi.mocked(console.info).mock.calls.at(-1)?.[0]).toContain('"reason":"prefix-changed"');
      } finally {
        build.dispose();
      }
    }
  });

  it("lets a handoff pass an active builder and still checks the covered prefix", async () => {
    for (const edit of [false, true]) {
      const { calls, generateText } = deferred();
      const { threads, appended, state, build } = setup(generateText);
      threads.set("t", overBudgetThread("a"));
      build.onSettled("bot", "t");
      await tick();
      state.busy = true;
      threads.get("t")!.push(message("send", "continue"));
      build.allowAppend("t");
      if (edit) threads.get("t")![0]!.text = "edited";
      calls[0]!.resolve("SUMMARY\nEarlier decisions retained.");
      await build.idle();
      expect(appended).toHaveLength(0);
      state.busy = false;
      build.onSettled("bot", "t");
      expect(appended).toHaveLength(edit ? 0 : 1);
      build.dispose();
    }
  });

  it("a switch to an engine without generateText mid-build waits 0", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, state, build } = setup(generateText);
    threads.set("t", overBudgetThread("a"));

    build.onSettled("bot", "t");
    await tick();
    state.busy = true;
    threads.get("t")!.push(message("send", "next on Codex"));
    const summarizes = vi.fn(() => true);
    const settled = build.settle("t", { generateText: undefined, textTimeoutMs: undefined }, 90_000, summarizes);

    expect(calls[0]!.signal?.aborted).toBe(true);
    expect(await settled).toBe(0);
    expect(summarizes).not.toHaveBeenCalled();
    calls[0]!.resolve("SUMMARY\nlate");
    await build.idle();
    expect(appended).toEqual([]);
  });

  it("an engine without textTimeoutMs waits 0", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, state, build } = setup(generateText);
    threads.set("t", overBudgetThread("a"));

    build.onSettled("bot", "t");
    await tick();
    state.busy = true;
    threads.get("t")!.push(message("send", "next on agy"));
    const settled = build.settle("t", { generateText: async () => "SUMMARY\nagy", textTimeoutMs: undefined }, 90_000, () => true);

    expect(calls[0]!.signal?.aborted).toBe(true);
    expect(await settled).toBe(0);
    await build.idle();
    expect(appended).toEqual([]);
  });

  it("a send whose context fits waits 0 and lands nothing", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, state, build } = setup(generateText);
    threads.set("t", overBudgetThread("a"));

    build.onSettled("bot", "t");
    await tick();
    state.busy = true;
    threads.get("t")!.push(message("send", "next on a bigger window"));
    const settled = build.settle("t", claudeSend, 90_000, () => false);

    expect(calls[0]!.signal?.aborted).toBe(true);
    expect(await settled).toBe(0);
    await build.idle();
    expect(appended).toEqual([]);
  });

  it("cap aborts a stalled build and the send runs a fresh inline summary", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, state, build, sendPrepares } = setup(generateText);
    threads.set("t", overBudgetThread("a"));

    build.onSettled("bot", "t");
    await tick();
    state.busy = true;
    threads.get("t")!.push(message("send", "next question"));
    const settled = build.settle("t", claudeSend, 90_000, () => true);
    await vi.advanceTimersByTimeAsync(90_000);
    const waited = await settled;

    expect(waited).toBe(90_000);
    expect(calls[0]!.signal?.aborted).toBe(true);
    expect(appended).toEqual([]);
    // After a stalled build aborts, the send still gets a fresh inline summary call.
    const instance = { generateText: vi.fn(async () => "SUMMARY\nsecond"), textTimeoutMs: 90_000 };
    const summarize = inlineSummarizer(instance, waited);
    expect(summarize).toBeTypeOf("function");
    const { prepared } = await sendPrepares("t", "send", { summarize });
    expect(instance.generateText).toHaveBeenCalledTimes(1);
    expect(instance.generateText).toHaveBeenCalledWith(expect.any(String));
    expect(prepared.status).toBe("ready");
    expect(prepared.status === "ready" && isFallbackSummary(prepared.compaction!.summary)).toBe(false);

    calls[0]!.resolve("SUMMARY\nlate");
    await build.idle();
    expect(appended).toEqual([]);
  });

  it("failure lands no row", async () => {
    const generateText = vi.fn(async () => {
      throw new Error("provider unavailable");
    });
    const { threads, appended, build } = setup(generateText);
    threads.set("t", overBudgetThread("a"));

    build.onSettled("bot", "t");
    await build.idle();
    expect(generateText).toHaveBeenCalledTimes(1);
    expect(appended).toEqual([]);

    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    build.onSettled("bot", "t");
    await build.idle();
    expect(generateText).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(MINUTE);
    await build.idle();
    expect(generateText).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    build.onSettled("bot", "t");
    await build.idle();
    expect(generateText).toHaveBeenCalledTimes(2);
    expect(appended).toEqual([]);
  });

  it("dispose aborts", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, build } = setup(generateText);
    threads.set("t", overBudgetThread("a"));

    build.onSettled("bot", "t");
    await tick();
    expect(calls).toHaveLength(1);
    build.dispose();
    await build.idle();

    expect(calls[0]!.signal?.aborted).toBe(true);
    calls[0]!.resolve("SUMMARY\nlate");
    await tick();
    expect(appended).toEqual([]);
    build.onSettled("bot", "t");
    await build.idle();
    expect(calls).toHaveLength(1);
  });

  it("send-after queued at settle reuses the build", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, state, build, sendPrepares } = setup(generateText);
    threads.set("t", overBudgetThread("a"));

    // The drain subscriber runs right after the main fold: it appends the held
    // line and claims the bot before the build's first await returns.
    build.onSettled("bot", "t");
    const drained = message("drained", "DRAINED-LINE ".repeat(25_000));
    threads.get("t")!.push(drained);
    state.busy = true;
    const settled = build.settle("t", claudeSend, 90_000, () => true);
    await tick();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt).not.toContain("DRAINED-LINE");
    calls[0]!.resolve("SUMMARY\nbuilt");
    await settled;

    expect(appended).toHaveLength(1);
    expect(appended[0]!.compaction.coveredThroughId).not.toBe("drained");
    const { prepared, summarize } = await sendPrepares("t", "drained");
    expect(summarize).not.toHaveBeenCalled();
    expect(prepared).toMatchObject({ status: "ready", compactionId: appended[0]!.id });
  });

  it("builds from the real prompt and saves the row before the engine's next turn compacts", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, state, build } = setup(generateText);
    Object.assign(state, gate, { nativePrompt: { last: 33_741, growth: 0 } });
    threads.set("t", nativeTurn("plant", "remember BISON-5861"));
    build.onSettled("bot", "t");
    await tick();
    expect(calls).toHaveLength(0);

    threads.get("t")!.push(...nativeTurn("fill1", harbor(22_800)));
    state.nativePrompt = { last: 58_114, growth: 24_373 };
    build.onSettled("bot", "t");
    await quiet();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt).toContain("BISON-5861");
    expect(calls[0]!.prompt).not.toContain("harbor lights");

    state.busy = true;
    threads.get("t")!.push(message("fill2-u", harbor(22_800)));
    calls[0]!.resolve("SUMMARY\nBISON-5861 kept");
    await build.idle();

    expect(appended).toHaveLength(1);
    expect(appended[0]!.compaction).toMatchObject({ summary: `BISON-5861 kept\n\n${valuesBlock(["remember BISON-5861"])}`, coveredThroughId: "plant-b", firstKeptId: "fill1-u" });
    expect(threads.get("t")!.map((row) => row.id)).toEqual(["plant-u", "plant-b", "fill1-u", "fill1-b", "fill2-u", "build-0"]);
  });

  it("sends the settle's prompt and lands its summary whenever the build runs", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, state, build } = setup(generateText);
    Object.assign(state, gate, { nativePrompt: nearPrompt });
    threads.set("t", nearThread());
    const settled = await settledBuild(nearThread());

    build.onSettled("bot", "t");
    await quiet();
    expect(calls.map((call) => call.prompt)).toEqual([settled.prompt]);
    calls[0]!.resolve(digest(calls[0]!.prompt));
    await build.idle();
    expect(appended.map((row) => row.compaction.summary)).toEqual([settled.summary]);
  });

  it("starts a native build once its chat has stayed quiet", async () => {
    const { calls, generateText } = deferred();
    const { threads, state, build } = setup(generateText);
    Object.assign(state, gate, { nativePrompt: nearPrompt });
    threads.set("t", nearThread());

    build.onSettled("bot", "t");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(calls).toHaveLength(0);
    expect(build.inflight("t")).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(1);
  });

  it("runs a native build at the first settle after 30 s of back-to-back turns, so a later send never pays for it", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, state, build } = setup(generateText);
    Object.assign(state, gate, { nativePrompt: nearPrompt });
    threads.set("t", nearThread());
    build.onSettled("bot", "t");
    await tick();
    const turn = async () => {
      state.busy = true;
      await vi.advanceTimersByTimeAsync(1_500);
      state.busy = false;
      build.onSettled("bot", "t");
      await tick();
    };
    for (let at = 0; at < 19; at++) await turn();
    expect(calls).toHaveLength(0);
    await turn();
    expect(calls).toHaveLength(1);
    calls[0]!.resolve(digest(calls[0]!.prompt));
    await build.idle();
    expect(appended).toHaveLength(1);
    expect(build.inflight("t")).toBe(false);
  });

  it("makes no call for a native build whose chat was deleted while it waited", async () => {
    const { calls, generateText } = deferred();
    const { threads, state, build, store } = setup(generateText);
    Object.assign(state, gate, { nativePrompt: nearPrompt });
    threads.set("t", nearThread());
    build.onSettled("bot", "t");
    await tick();
    threads.delete("t");
    store.taskByThread = () => undefined;
    await quiet();
    expect(calls).toHaveLength(0);
    expect(build.inflight("t")).toBe(false);
  });

  it("keeps a native build off the turn the engine compacts in, with the settle's prompt", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, state, build } = setup(generateText);
    Object.assign(state, gate, { nativePrompt: nearPrompt });
    threads.set("t", nearThread());
    const settled = await settledBuild(nearThread());
    build.onSettled("bot", "t");
    await tick();

    state.busy = true;
    threads.get("t")!.push(message("c-u", "next request"));
    const inputs = { plan: planCompaction({ messages: threads.get("t")!, contextWindow: gate.window, nativeAt: gate.nativeAt }), taskRecordText: "Goal: build" };
    expect(await build.settle("t", claudeSend, 90_000, () => false, { grace: { ...inputs, grace: { ...grace, nativeAt: gate.nativeAt } } })).toBe(0);
    await quiet();
    expect(calls).toHaveLength(0);
    expect(build.inflight("t")).toBe(true);

    threads.get("t")!.push(message("c-b", "noted", { role: "bot" }));
    Object.assign(state, { busy: false, nativePrompt: { last: 12_000, growth: -46_114 }, record: "Goal: moved on" });
    build.onSettled("bot", "t");
    await tick();
    expect(calls.map((call) => call.prompt)).toEqual([settled.prompt]);
    calls[0]!.resolve(digest(calls[0]!.prompt));
    await build.idle();
    expect(appended.map((row) => row.compaction.summary)).toEqual([settled.summary]);
    expect(threads.get("t")!.map((row) => row.id)).toEqual(["a-u", "a-b", "b-u", "b-b", "c-u", "c-b", "build-0"]);
  });

  it("waits out a turn the engine did not compact in, then builds once the chat is quiet", async () => {
    const { calls, generateText } = deferred();
    const { threads, state, build } = setup(generateText);
    Object.assign(state, gate, { nativePrompt: nearPrompt });
    threads.set("t", nearThread());
    build.onSettled("bot", "t");
    await tick();

    state.busy = true;
    await quiet();
    threads.get("t")!.push(...nativeTurn("c", "short"));
    Object.assign(state, { busy: false, nativePrompt: { last: 59_500, growth: 1_386 } });
    build.onSettled("bot", "t");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt).not.toContain("short");
  });

  it("builds once a turn that never settles this chat lets go of the bot", async () => {
    const { calls, generateText } = deferred();
    const { threads, state, build } = setup(generateText);
    Object.assign(state, gate, { nativePrompt: nearPrompt });
    threads.set("t", nearThread());
    build.onSettled("bot", "t");
    await tick();

    state.busy = true;
    await quiet();
    expect(calls).toHaveLength(0);
    state.busy = false;
    await quiet();
    expect(calls).toHaveLength(1);
  });

  it("makes no call for a native build that waited while the send summarized for itself", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, state, build } = setup(generateText);
    Object.assign(state, gate, { nativePrompt: nearPrompt });
    threads.set("t", nearThread());
    build.onSettled("bot", "t");
    // the send claims its turn before the build has read its inputs
    state.busy = true;
    const inputs = { plan: planCompaction({ messages: threads.get("t")!, contextWindow: gate.window, nativeAt: gate.nativeAt }), taskRecordText: "Goal: build" };
    await build.settle("t", claudeSend, 90_000, () => true, { grace: { ...inputs, grace: { ...grace, fresh: true, nativeAt: gate.nativeAt } } });
    threads.get("t")!.push(message("inline", "", { role: "bot", kind: "compaction", compaction: {
      v: 1, summary: "the send's own summary", coveredThroughId: "a-b", firstKeptId: "b-u",
      contextWindow: gate.window, estimatedTokensBefore: 1_000, sourceMessageCount: 2,
    } }), ...nativeTurn("c", "short"));
    state.busy = false;
    build.onSettled("bot", "t");
    await quiet();
    expect(calls).toHaveLength(0);
    expect(appended).toEqual([]);
    expect(build.inflight("t")).toBe(false);
  });

  it.each([
    ["normal text", { last: 900_000, growth: 20_000 }],
    ["dense text", { last: 960_000, growth: 5_000 }],
  ])("lands first near the default point on %s", async (_label, nativePrompt) => {
    let onCall = () => {};
    const { threads, appended, state, build } = setup(async () => {
      onCall();
      return "SUMMARY\nbuilt";
    });
    onCall = () => {
      state.busy = true;
    };
    const messages = Array.from({ length: 40 }, (_, index) => nativeTurn(`t${index}`, harbor(20_000))).flat();
    expect(planCompaction({ messages, contextWindow: 1_000_000, nativeAt: 967_000 })).toMatchObject({ needed: false });
    Object.assign(state, { window: 1_000_000, nativeAt: 967_000, nativePrompt });
    threads.set("t", messages);

    build.onSettled("bot", "t");
    await build.idle();
    await quiet();
    await build.idle();

    expect(state.busy).toBe(true);
    expect(appended).toHaveLength(1);
    expect(appended[0]!.compaction).toMatchObject({ coveredThroughId: "t15-b", firstKeptId: "t16-u" });
  });

  it("builds once per native cycle until a boundary or real new growth", async () => {
    const { threads, appended, state, build } = setup(async () => "SUMMARY\nbuilt");
    Object.assign(state, gate);
    threads.set("t", nativeTurn("a", harbor(9_000)));
    const settle = async (id: string, last: number, growth: number) => {
      threads.get("t")!.push(...nativeTurn(id, harbor(9_000)));
      state.nativePrompt = { last, growth };
      build.onSettled("bot", "t");
      await build.idle();
      await quiet();
      await build.idle();
      return appended.length;
    };

    expect(await settle("b", 58_114, 24_373)).toBe(1);
    expect(await settle("c", 59_500, 1_386)).toBe(1);
    expect(await settle("d", 60_900, 1_400)).toBe(1);
    expect(await settle("e", 20_245, -40_655)).toBe(1);
    expect(await settle("f", 60_000, 39_755)).toBe(2);
    expect(await settle("g", 61_000, 1_000)).toBe(2);
    expect(await settle("h", 66_800, 5_800)).toBe(3);
  });

  it("never builds a no-op near the engine's point", async () => {
    const generateText = vi.fn(async () => "SUMMARY\nbuilt");
    const { threads, appended, state, build } = setup(generateText);
    Object.assign(state, gate, { nativePrompt: { last: 58_114, growth: 24_373 } });
    threads.set("t", nativeTurn("a", harbor(9_000)));
    build.onSettled("bot", "t");
    await build.idle();
    expect(generateText).not.toHaveBeenCalled();

    threads.get("t")!.push(...nativeTurn("b", harbor(9_000)));
    build.onSettled("bot", "t");
    await quiet();
    await build.idle();
    expect(appended).toHaveLength(1);
    expect(appended[0]!.compaction).toMatchObject({ coveredThroughId: "a-b", firstKeptId: "b-u" });

    generateText.mockClear();
    state.nativePrompt = { last: 20_245, growth: -37_869 };
    build.onSettled("bot", "t");
    await quiet();
    await build.idle();
    state.nativePrompt = { last: 59_000, growth: 38_755 };
    build.onSettled("bot", "t");
    await quiet();
    await build.idle();
    expect(generateText).not.toHaveBeenCalled();
    expect(appended).toHaveLength(1);
  });

  describe("a build queued behind another bot", () => {
    // The turn after the snapshot compacts: the send resumes, then settles on a small prompt.
    const queuedThenCompacted = async (history: Message[]) => {
      const { calls, generateText } = deferred();
      const harness = setup(generateText);
      const { threads, state, build } = harness;
      threads.set("other", overBudgetThread("o"));
      build.onSettled("bot", "other");
      await tick();
      Object.assign(state, gate, { nativePrompt: { last: 58_114, growth: 24_373 } });
      threads.set("t", history);
      build.onSettled("bot", "t");
      threads.get("t")!.push(message("next-u", "next request"));
      const inputs = { plan: planCompaction({ messages: threads.get("t")!, contextWindow: gate.window, nativeAt: gate.nativeAt }), taskRecordText: "Goal: build" };
      expect(await build.settle("t", claudeSend, 90_000, () => false, { grace: { ...inputs, grace: { ...grace, nativeAt: gate.nativeAt } } })).toBe(0);
      threads.get("t")!.push(message("next-b", "noted", { role: "bot" }));
      state.nativePrompt = { last: 12_000, growth: -46_114 };
      build.onSettled("bot", "t");
      return { ...harness, calls };
    };
    const near = () => [...nativeTurn("a", harbor(9_000)), ...nativeTurn("b", harbor(9_000))];

    it("still builds its checkpoint after the engine compacts", async () => {
      const { calls, appended, build } = await queuedThenCompacted(near());
      calls[0]!.resolve("SUMMARY\nother");
      await quiet();
      expect(calls).toHaveLength(2);
      calls[1]!.resolve("SUMMARY\nkept");
      await build.idle();
      expect(appended.filter((row) => row.threadId === "t").map((row) => row.compaction)).toMatchObject([{ summary: "kept", coveredThroughId: "a-b", firstKeptId: "b-u" }]);
    });

    it("does not reuse a replaced session's reading", async () => {
      const { calls, appended, state, build } = await queuedThenCompacted(near());
      state.cursor = "replaced";
      calls[0]!.resolve("SUMMARY\nother");
      await build.idle();
      expect(calls).toHaveLength(1);
      expect(appended.map((row) => row.threadId)).toEqual(["other"]);
    });

    it("goes by the estimate once its session is replaced", async () => {
      const { calls, appended, state, build } = await queuedThenCompacted([...nativeTurn("a", harbor(9_000)), ...nativeTurn("b", harbor(70_000))]);
      const estimated = vi.fn(async () => "SUMMARY\nestimated");
      Object.assign(state, { cursor: "replaced", generateText: estimated });
      calls[0]!.resolve("SUMMARY\nother");
      await build.idle();
      expect(estimated).toHaveBeenCalled();
      expect(appended.filter((row) => row.threadId === "t")).toHaveLength(1);
    });
  });

  it("keeps the per-leaf budget when near builds fail", async () => {
    const generateText = vi.fn(async () => {
      throw new Error("provider unavailable");
    });
    const { threads, appended, state, build } = setup(generateText);
    Object.assign(state, gate, { nativePrompt: { last: 58_114, growth: 24_373 } });
    threads.set("t", [...nativeTurn("a", harbor(9_000)), ...nativeTurn("b", harbor(9_000))]);

    build.onSettled("bot", "t");
    await quiet();
    await build.idle();
    expect(generateText).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await quiet();
    await build.idle();
    expect(generateText).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    build.onSettled("bot", "t");
    await build.idle();
    expect(generateText).toHaveBeenCalledTimes(2);
    expect(appended).toEqual([]);
  });

  it("drops a native build whose leaf was rewound mid-turn", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, state, build } = setup(generateText);
    Object.assign(state, gate, { nativePrompt: { last: 58_114, growth: 24_373 } });
    threads.set("t", [...nativeTurn("a", harbor(9_000)), ...nativeTurn("b", harbor(9_000))]);
    build.onSettled("bot", "t");
    await quiet();
    expect(calls).toHaveLength(1);

    state.busy = true;
    threads.set("t", [...nativeTurn("a", harbor(9_000)), message("edit", "edited")]);
    calls[0]!.resolve("SUMMARY\nbuilt");
    await build.idle();
    expect(appended).toEqual([]);
  });

  it("ignores the real prompt on an engine with no native point", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, state, build } = setup(generateText);
    Object.assign(state, { nativeAt: null, nativePrompt: { last: 900_000, growth: 50_000 } });
    threads.set("t", [...nativeTurn("a", harbor(100)), ...nativeTurn("b", harbor(100))]);
    build.onSettled("bot", "t");
    await tick();
    expect(calls).toHaveLength(0);

    threads.set("t", overBudgetThread("c"));
    build.onSettled("bot", "t");
    await tick();
    expect(calls).toHaveLength(1);
    state.busy = true;
    calls[0]!.resolve("SUMMARY\nbuilt");
    await build.idle();
    expect(appended).toEqual([]);
  });

  it("falls back to the estimate when a native engine has reported no size", async () => {
    const generateText = vi.fn(async () => "SUMMARY\nbuilt");
    const { threads, appended, state, build } = setup(generateText);
    Object.assign(state, gate);
    threads.set("t", [...nativeTurn("a", harbor(9_000)), ...nativeTurn("b", harbor(9_000))]);
    build.onSettled("bot", "t");
    await build.idle();
    expect(generateText).not.toHaveBeenCalled();

    threads.get("t")!.push(...nativeTurn("c", harbor(50_000)));
    build.onSettled("bot", "t");
    await build.idle();
    expect(appended).toHaveLength(1);
  });
});

describe("inline summarizer after a build wait", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("settle returns the wait", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, state, build } = setup(generateText);
    threads.set("t", overBudgetThread("a"));
    expect(await build.settle("t", claudeSend, 90_000, () => true)).toBe(0);

    build.onSettled("bot", "t");
    await tick();
    state.busy = true;
    threads.get("t")!.push(message("send", "next question"));
    const settled = build.settle("t", claudeSend, 90_000, () => true);
    await vi.advanceTimersByTimeAsync(5_000);
    calls[0]!.resolve("SUMMARY\nbuilt");

    expect(await settled).toBe(5_000);
    expect(appended).toHaveLength(1);
    expect(await build.settle("t", claudeSend, 90_000, () => true)).toBe(0);
  });

  it("a full wait still runs a fresh inline summary call", async () => {
    const { threads, sendPrepares } = setup();
    threads.set("t", overBudgetThread("a"));
    threads.get("t")!.push(message("send", "next question"));
    const instance = { generateText: vi.fn(async () => "SUMMARY\nsecond"), textTimeoutMs: 90_000 };

    const summarize = inlineSummarizer(instance, 90_000);
    expect(summarize).toBeTypeOf("function");
    expect(inlineSummarizer(instance, 120_000)).toBeTypeOf("function");
    const { prepared } = await sendPrepares("t", "send", { summarize });

    expect(instance.generateText).toHaveBeenCalledWith(expect.any(String));
    expect(prepared.status).toBe("ready");
    expect(prepared.status === "ready" && isFallbackSummary(prepared.compaction!.summary)).toBe(false);
  });

  it("a build that fails partway leaves the inline call its full timeout", async () => {
    const { calls, generateText } = deferred();
    const { threads, appended, state, build } = setup(generateText);
    threads.set("t", overBudgetThread("a"));

    build.onSettled("bot", "t");
    await tick();
    state.busy = true;
    threads.get("t")!.push(message("send", "next question"));
    const settled = build.settle("t", claudeSend, 90_000, () => true);
    await vi.advanceTimersByTimeAsync(30_000);
    calls[0]!.reject(new Error("provider unavailable"));
    const waited = await settled;

    expect(waited).toBe(30_000);
    expect(appended).toEqual([]);
    const instance = { generateText: vi.fn(async () => "SUMMARY\nsecond"), textTimeoutMs: 90_000 };
    await inlineSummarizer(instance, waited)!("prompt");
    expect(instance.generateText).toHaveBeenCalledWith("prompt");
  });

  it("waiting past 30 s still runs a fresh inline summary call", async () => {
    const { threads, sendPrepares } = setup();
    threads.set("t", overBudgetThread("a"));
    threads.get("t")!.push(message("send", "next question"));
    const instance = { generateText: vi.fn(async () => "SUMMARY\nsecond"), textTimeoutMs: 90_000 };

    const summarize = inlineSummarizer(instance, 30_001);
    expect(summarize).toBeTypeOf("function");
    const { prepared } = await sendPrepares("t", "send", { summarize });

    expect(instance.generateText).toHaveBeenCalledWith(expect.any(String));
    expect(prepared.status === "ready" && isFallbackSummary(prepared.compaction!.summary)).toBe(false);
  });

  it("no wait means today's call with no timeout override", async () => {
    const instance = { generateText: vi.fn(async () => "SUMMARY\nsecond"), textTimeoutMs: 90_000 };
    await inlineSummarizer(instance, 0)!("prompt");
    expect(instance.generateText).toHaveBeenCalledWith("prompt");
    expect(inlineSummarizer({ generateText: undefined, textTimeoutMs: 90_000 }, 0)).toBeUndefined();
  });

  it.each([0, 30_000])("checks the send before and after an inline call with a %s ms wait", async (waited) => {
    const { calls, generateText } = deferred();
    let current = true;
    const summarize = inlineSummarizer({ generateText, textTimeoutMs: 90_000 }, waited, () => current)!;
    const pending = summarize("first");
    expect(calls).toHaveLength(1);
    current = false;
    calls[0]!.resolve("SUMMARY\nlate");
    await expect(pending).rejects.toThrow(/aborted/);
    await expect(summarize("next")).rejects.toThrow(/aborted/);
    expect(calls).toHaveLength(1);
  });

  it("an undeclared deadline still calls generateText after a wait", async () => {
    const instance = { generateText: vi.fn(async () => "SUMMARY\nsecond"), textTimeoutMs: undefined };
    await inlineSummarizer(instance, 50_000)!("prompt");
    await inlineSummarizer(instance, 0)!("prompt");
    expect(instance.generateText).toHaveBeenCalledTimes(2);
    expect(instance.generateText).toHaveBeenCalledWith("prompt");
  });
});

describe("summary build wiring", () => {
  const index = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "index.ts"), "utf8");

  it("builds first in the main fold, settles before prepare, and disposes on shutdown", () => {
    expect(index).toMatch(/summaryBuild\.onSettled\(bot\.id, event\.threadId\);\s*summaryRepair\.onSettled\(bot\.id, event\.threadId\);/);
    expect(index).toContain("const sessionResumes = !taskOnly && planSummaryGrace(graceInputs).safe;");
    expect(index).toContain("plan: grace || samePlan ? planBeforeSummary : undefined,");
    expect(index).toContain("inlineNotes === notesBeforeSummary && plannedAt === threadVersion(threadId)");
    expect(index).toContain("const summarySkipped = !codexHistory && sessionResumes && (summaryBuild.inflight(threadId) || fitsOnNativePrompt(planBeforeSummary));");
    expect(index).toContain("grace: graceInputs, onWait: onSummaryWait");
    expect(index.split("90_000, () => summarizesOnEstimate(planBeforeSummary), {")).toHaveLength(3);
    const settle = index.indexOf("const summaryWaitMs = deferSummary || codexHistory ? 0 : await summaryBuild.settle(");
    expect(settle).toBeGreaterThan(index.indexOf("async function startClaimedTurn("));
    expect(settle).toBeLessThan(index.indexOf("  const prepared = !deferSummary && nativeReplay ? nativeReplay : await prepareContext("));
    expect(index).toContain("const usePlannedContext = summarySkipped || codexHistory;");
    expect(index).toContain("activeMessages, summaryWaitMs, !deferSummary && usePlannedContext ? summaryGrace : undefined, sessionResumes ? nativeCycle : undefined,");
    expect(index).toContain("requestText: systemUpdate + text, recycle: summaryGrace.recycle || systemRecycle");
    expect(index).toContain("const finalGrace = summarySkipped ? planSummaryGrace(finalGraceInputs) : null;");
    expect(index).toMatch(/summaryBuild\.dispose\(\);\s*summaryRepair\.dispose\(\);/);
  });

  it("the 1:1 send's inline call runs on the deadline left after the wait; the room path is unchanged", () => {
    const sends = index.split("summarize: inlineSummarizer(summaryInstance(instance, model), waitedMs, ownsSend),");
    expect(sends).toHaveLength(2);
    expect(sends[0]!.lastIndexOf("const summaryWaitMs = deferSummary || codexHistory ? 0 : await summaryBuild.settle(")).toBeGreaterThan(sends[0]!.lastIndexOf("async function startClaimedTurn("));
    const room = index.slice(index.indexOf("  const roomStopped = "), index.indexOf("  if (roomStopped()) return false;"));
    expect(room).toContain("return instance.generateText!(prompt);");
    expect(room).toContain("deadlineMs: instance.textTimeoutMs ?? null,");
  });

  it("the 1:1 compact log reports the deadline the inline call gets", () => {
    const send = index.split("summarize: inlineSummarizer(summaryInstance(instance, model), waitedMs, ownsSend),")[1]!;
    expect(send.slice(0, send.indexOf("}, record),"))).toContain("deadlineMs: inlineDeadlineMs(instance, waitedMs),");
    expect(inlineDeadlineMs({ textTimeoutMs: 90_000 }, 30_000)).toBe(90_000);
    expect(inlineDeadlineMs({ textTimeoutMs: 90_000 }, 0)).toBe(90_000);
    expect(inlineDeadlineMs({ textTimeoutMs: undefined }, 30_000)).toBeNull();
  });
});
