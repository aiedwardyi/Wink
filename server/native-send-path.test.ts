import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { modelRequirements, sameModelSelection } from "../shared/model-selection.ts";
import { currentModel, replacedModelLine, savedModel } from "../shared/replaced-models.ts";
import { hasExplicitProvider, resolveAutomaticSelection, supportsAutomaticBot } from "./automatic-selection.ts";
import { SIGN_IN_UNCONFIRMED } from "./bot-accounts.ts";
import * as compaction from "./context-compaction.ts";
import type { ModelSelection } from "./contracts.ts";
import { closeMessageDb, threadVersion } from "./message-db.ts";
import { decodeCodexSelection, OFFICIAL_CODEX_PROVIDER } from "./drivers/codex-catalog.ts";
import { PaneDeliveries, planPaneDelivery } from "./pane-delivery.ts";
import { applyPendingModel, automaticContinuity } from "./pending-model.ts";
import { startedTurn } from "./send-receipt.ts";
import { composeUserTurnPrompt } from "./replies.ts";
import { continueQueuedDrainIfIdle } from "./steer-queue.ts";
import { Store, type Message } from "./store.ts";
import { createSummaryBuild, inlineDeadlineMs, inlineSummarizer, type SummaryBuild } from "./summary-build.ts";
import * as summaryRepair from "./summary-repair.ts";
import { summaryInstance } from "./summary-instance.ts";
import { handoffContext, handoffReferences } from "./switch-context.ts";
import { asksNudge, isStatusTurn } from "./task-asks.ts";
import * as turnContext from "./turn-context.ts";
import type { NativePrompt, ResumeSeed } from "./turn-context.ts";
import type { ContextCompactionV1 } from "../shared/context-compaction.ts";
import { deferred } from "./testing/fragile.ts";
import { wholeChat } from "./testing/whole-chat.ts";

// Setup loads the planner before the fake model clock takes over.
vi.hoisted(() => { vi.resetModules(); });
vi.mock("node:timers/promises", async (original) => ({
  ...await original<typeof import("node:timers/promises")>(),
  setImmediate: () => Promise.resolve(),
}));


// Execute the production send path without booting the server.
const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const start = source.indexOf("  const modelContextWindow =");
const waits = source.slice(source.indexOf("  let summaryWait: SummaryWait"), source.indexOf("  // Model context follows the active branch only."));
const body = waits + source.slice(start, source.indexOf("  ensureChatLatency({ sendId: latencySendId", start));
const lateStart = source.indexOf("const waitedMs = await summaryBuild.settle(", source.indexOf("const replayOverflow ="));
const lateWait = source.slice(lateStart, source.indexOf(";", lateStart) + 1);
const javascript = ts.transpileModule(`async function run(scope) { with (scope) {
  ${body}
  const overflow = async (requestText, systemRecycle = false) => {
    const replayOverflow = codexHistory;
    const finalGraceInputs = { ...graceInputs, grace: { ...summaryGrace, requestText, recycle: summaryGrace.recycle || systemRecycle } };
    ${lateWait}
    return prepareContext(store.activePath(threadId), waitedMs);
  };
  return { prepared, summarySkipped, summaryWaitMs, prepareContext, codexHistory, requestTokens, replayRoom, overflow, ownerHandoff };
} }`, {
  compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None },
}).outputText;
const runSend = new Function(`${javascript}\nreturn run;`)() as (scope: object) => Promise<any>;
const buildStart = source.indexOf("const summaryBuild = createSummaryBuild(");
const runBuild = new Function("scope", `with (scope) { ${source.slice(buildStart, source.indexOf("\n});", buildStart) + 4)} return summaryBuild; }`);
const selectionSource = source.slice(source.indexOf("const automaticSaves ="), source.indexOf("// New bots prefer"));
const runSelector = new Function("scope", "with (scope) { " + ts.transpile(selectionSource, { target: ts.ScriptTarget.ESNext }) + " return resolvedBotSelection; }");
const selectionDeps = {
  automaticRequirements: modelRequirements, sameModelSelection, currentModel, savedModel, replacedModelLine, resolveAutomaticSelection, automaticContinuity,
  accounts: { get: () => undefined, snapshot: [] },
  botAccounts: {
    resolve: (bot: { modelSelection: ModelSelection }) => bot.modelSelection,
    catalogInstanceId: (choice: ModelSelection) => choice.instanceId,
    normalizeEffort: (choice: ModelSelection) => choice,
    messageModel: (choice: ModelSelection) => choice,
    automaticRoute: async (choice: ModelSelection) => choice,
  },
  hasExplicitProvider, supportsAutomaticBot, SIGN_IN_UNCONFIRMED,
};

const MODEL = "claude-opus-5-6";
const THREAD = "thread";
const message = (id: string, text: string, patch: Partial<Message> = {}): Message => ({ id, at: 1_000, role: "user", kind: "text", text, ...patch });
const turn = (id: string, text: string) => [message(`${id}-u`, text), message(`${id}-b`, "noted", { role: "bot" })];
const harbor = (tokens: number) => "the harbor lights came on early and the tide was calm.\n".repeat(Math.ceil((tokens * 3) / 55));
const fillers = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => turn(`fill${from + index}`, harbor(63_000))).flat();

const builds: SummaryBuild[] = [];
const quiet = () => vi.advanceTimersByTimeAsync(2_000);

function setup({ messages, nativePrompt, driverKind = "claudeAgent", model = MODEL, catalog = 1_000_000, env = {} }: {
  messages: Message[];
  nativePrompt?: NativePrompt;
  driverKind?: string;
  model?: string;
  catalog?: number;
  env?: Record<string, string>;
}) {
  const rows = [...messages];
  const appended: Array<Message & { compaction: ContextCompactionV1 }> = [];
  const generateText = vi.fn(async (_prompt: string): Promise<string> => "SUMMARY\nthe harbor decisions");
  const store = {
    holdPaneNotes: vi.fn(),
    settleTaskPacket: vi.fn(),
    markPaneNotesDelivered: vi.fn(),
    taskByThread: () => task as never,
    activePath: () => [...rows],
    groupByThread: () => undefined,
    activeLeaf: () => rows.at(-1)?.id ?? null,
    messagesFor: () => rows,
    patchMessage: (_threadId: string, id: string, patch: Partial<Message>) => {
      const at = rows.findIndex((row) => row.id === id);
      if (at < 0) return null;
      rows[at] = { ...rows[at]!, ...patch };
      return rows[at];
    },
    appendMessage: (_threadId: string, row: Omit<Message, "id" | "at">) => {
      const saved = { ...row, id: `m${rows.length}`, at: 1_000 };
      rows.push(saved);
      return saved;
    },
    appendCompaction: (_threadId: string, value: ContextCompactionV1) => {
      const saved = { id: `summary-${appended.length}`, at: 1_000, role: "bot", kind: "compaction", compaction: value } satisfies Message;
      rows.push(saved);
      appended.push(saved);
      return saved;
    },
  };
  let instanceId = driverKind === "codex" ? "codex" : "claude";
  const task: { nativePrompt?: NativePrompt; resumeCursors: Record<string, unknown>; resumeSeed?: ResumeSeed; lastInstanceId: string; lastModel: string } = {
    nativePrompt,
    resumeCursors: { [instanceId]: "s1" },
    resumeSeed: { instanceId, cursor: "s1", compactionId: null },
    lastInstanceId: instanceId,
    lastModel: model,
  };
  const instance = {
    driverKind,
    models: { options: [{ id: model, contextWindow: catalog }] },
    generateText,
    textModel: "claude-haiku-5-5",
    textTimeoutMs: 90_000,
    adapter: { capabilities: { sessionModelSwitch: "in-session", resumeCursor: true }, hasBackgroundWork: () => false },
  };
  const bot = { id: "bot", threadId: THREAD, rewound: false, busy: false };
  const record = { text: driverKind === "codex" ? "" : "Goal: hold the line" };
  const taskPacketForWrite = () => record.text ? record : undefined;
  const taskRecordBlock = () => record.text;
  const registry = { get: vi.fn(() => instance) };
  const resolvedBotSelection = vi.fn(async () => ({ instanceId, model }));
  const build: SummaryBuild = runBuild({
    ...compaction, ...turnContext, createSummaryBuild, summaryInstance, planPaneDelivery, summaryRepair: undefined,
    store: Object.assign(store, { bot: () => bot, patchRow: store.patchMessage }), registry, resolvedBotSelection,
    cfg: {}, accounts: { snapshot: [] }, process: { env: {} }, instanceConfigs: () => ({ [instanceId]: { environment: env } }),
    botHasActiveTurn: () => bot.busy, taskPacketForWrite, taskRecordBlock,
  });
  builds.push(build);
  const paneDeliveries = new PaneDeliveries(store);
  const send = async (text = "next request", recovering = false, current = () => true) => {
    const userMessage = store.appendMessage(THREAD, { role: "user", kind: "text", text });
    const skipTranscript = new Set([userMessage.id]);
    const result = await runSend({
      webhook: false, taskOnly: false, lane: false, joinedRoomThreads: new Set(), afterRefusal: false,
      ...compaction, ...turnContext, composeUserTurnPrompt, inlineDeadlineMs, inlineSummarizer, summaryInstance, asksNudge, isStatusTurn, goalsOf: () => [],
      codexModel: instance.driverKind === "codex" ? decodeCodexSelection(model) : undefined, OFFICIAL_CODEX_PROVIDER, heldQuestions: new Map(),
      handoffContext, handoffReferences, ownerSearchOpen: () => true, notOwnerChats: () => new Set(), turnStartedByUser: () => true, guestRoster: undefined, hiddenIds: undefined,
      store, threadVersion, chat: wholeChat(store, THREAD), paneDeliveries, planPaneDelivery, task, instance, model, instanceId, threadId: THREAD, bot, summaryBuild: build,
      cfg: {}, accounts: { snapshot: [] }, process: { env: {} }, instanceConfigs: () => ({ [instanceId]: { environment: env } }),
      limitWaits: { continuation: () => undefined }, registry: { get: () => undefined }, text, userMessage, skipTranscript, opts: {}, holdNotes: undefined, routineTurn: false, recovering, priorTaskPacket: undefined, commsDepth: 0,
      botId: bot.id, ownsSend: () => current() && store.taskByThread() === task,
      latencySendId: "send", memoryLookup: { ready: () => undefined }, taskPacketForWrite, taskRecordBlock, closeMergedAsks: () => ({ ids: [], shown: (record: unknown) => record, notes: () => [] }), persistTaskPacket: taskPacketForWrite, stampTaskResumePacket: () => undefined,
      unsettledRequest: () => "", unsettledLines: () => [], alongside: () => [], routines: undefined, lastUserInstruction: () => undefined, taskRows: (rows: Message[]) => rows, decodeInjectId: () => null, logSummaryCall: () => {}, startedTurn,
      appendDispatchError: (_botId: string, thread: string, _wake: boolean, detail: string, from?: Message["from"]) =>
        store.appendMessage(thread, { role: "bot", kind: "activity", ...(from ? { from } : {}), tool: { name: `error: ${detail}`, ok: false } }),
    });
    return { ...result, skipTranscript };
  };
  const handoffWithReplay = async (contextWindow: number) => {
    build.onSettled("bot", THREAD);
    await build.idle();
    expect(generateText).toHaveBeenCalled();
    expect(appended).toHaveLength(0);
    generateText.mockClear();
    instanceId = "claude";
    model = MODEL;
    instance.driverKind = "claudeAgent";
    instance.models.options = [{ id: model, contextWindow }];
    const { ownerHandoff, prepared } = await send("switch");
    expect(ownerHandoff).toBe(true);
    task.lastInstanceId = instanceId;
    task.lastModel = model;
    task.resumeCursors[instanceId] = "s2";
    task.resumeSeed = { instanceId, cursor: "s2", compactionId: prepared.compactionId, handoff: true };
    task.nativePrompt = { cursor: "s2", first: 120_000, last: 121_000, growth: 1_000, window: { model, tokens: contextWindow } };
    rows.push(message("switched", "noted", { role: "bot" }));
  };
  return { rows, appended, generateText, store, task, bot, build, send, handoffWithReplay, record, registry, instance, resolvedBotSelection };
}
type Harness = ReturnType<typeof setup>;

function codexReplay(first: number, last: number, growth: number, options: {
  catalog?: number;
  history?: Message[];
  env?: Record<string, string>;
} = {}) {
  const model = "gpt-6.3-astra";
  const catalog = options.catalog ?? 258_400;
  const h = setup({
    driverKind: "codex", model, catalog, env: options.env,
    nativePrompt: { cursor: "s1", first, last, growth, window: { model, tokens: catalog } },
    messages: [
      message("covered", "keep the harbor plan"),
      message("saved", "", { role: "bot", kind: "compaction", compaction: {
        v: 1, summary: "The harbor plan is approved.", coveredThroughId: "covered", firstKeptId: null,
        contextWindow: catalog, estimatedTokensBefore: 30, sourceMessageCount: 1,
      } }),
      ...(options.history ?? Array.from({ length: 70 }, (_, i) => turn(`t${i}`, "keep going")).flat()),
    ],
  });
  h.task.resumeSeed = { instanceId: "codex", cursor: "s1", compactionId: "saved", nativeReplay: true };
  return h;
}

function replayHistory(turns: number, replyTokens: number) {
  const history = Array.from({ length: turns }, (_, i) => [
    message(`u${i}`, "keep going"), message(`b${i}`, i < 8 ? harbor(replyTokens) : "noted", { role: "bot" }),
  ]).flat();
  return codexReplay(75_000, 145_000, 5_000, { history, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000" } });
}

async function replayHandoff(turns = 8, replyTokens = 20_000) {
  const h = replayHistory(turns, replyTokens);
  await h.handoffWithReplay(1_000_000);
  return h;
}

async function automaticReplay() {
  const h = await replayHandoff(60);
  h.record.text = "Keep the harbor plan";
  h.rows.at(-1)!.text = harbor(155_000);
  Object.assign(h.task, { threadId: THREAD });
  const choice: ModelSelection = { instanceId: "claude", model: MODEL, mode: "automatic", effort: "medium" };
  const bot = Object.assign(h.bot, { modelSelection: choice });
  const patchBot = vi.fn((_id: string, patch: { modelSelection: ModelSelection }) => Object.assign(bot, patch));
  const select = runSelector({
    ...selectionDeps, store: { bot: () => bot, patchBot }, registry: h.registry,
    liveAutomaticCandidate: () => ({
      instanceId: "claude", driverKind: "claudeAgent", defaultModel: MODEL, available: true, capabilities: {}, effortLevels: ["medium"],
    }),
  });
  h.resolvedBotSelection.mockImplementation(select);
  return { h, bot, patchBot, select, choice };
}

function holdReplayCalls(h: Harness) {
  const calls: Array<() => void> = [];
  const signals: AbortSignal[] = [];
  h.generateText.mockImplementation(async (prompt: string, options?: { signal?: AbortSignal }) => {
    if (options?.signal) signals.push(options.signal);
    await new Promise<void>(resolve => calls.push(resolve));
    return "SUMMARY\nkept " + createHash("sha256").update(prompt).digest("hex");
  });
  const finish = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    calls.shift()!();
    await vi.advanceTimersByTimeAsync(0);
  };
  return { calls, signals, finish };
}

async function crossAfterHandoff({ turns = 59, replyTokens = 20_000, growth = 1_000, reading = "current", reply = "noted" } = {}) {
  const h = await replayHandoff(turns, replyTokens);
  const live = () => compaction.planCompaction({
    messages: h.rows, contextWindow: 1_000_000, nativeAt: 167_000,
    nativePrompt: h.task.nativePrompt?.cursor === h.task.resumeCursors.claude ? h.task.nativePrompt : undefined,
  });
  expect(compaction.fitsOnNativePrompt(live())).toBe(true);
  h.build.onSettled("bot", THREAD);
  await h.build.idle();
  expect((await h.send()).summarySkipped).toBe(true);
  h.rows.push(message("reply", reply, { role: "bot" }));
  h.task.nativePrompt = { ...h.task.nativePrompt!, last: 121_000 + growth, growth };
  if (reading === "missing") h.task.nativePrompt = undefined;
  if (reading === "stale") h.task.nativePrompt!.cursor = "old";
  expect(live().needed).toBe(true);
  h.build.onSettled("bot", THREAD);
  await h.build.idle();
  expect(h.generateText).not.toHaveBeenCalled();
  expect(h.appended).toHaveLength(0);
  return h;
}

// CMP: Wink's row lands at fill12, Claude compacts during fill14, then the settle prompt.
async function afterClaudeCompacted() {
  const window = { model: MODEL, tokens: 1_000_000 };
  const h = setup({ messages: [...turn("plant", "remember the code word"), ...fillers(1, 12)], nativePrompt: { cursor: "s1", first: 11_254, last: 832_054, growth: 68_400, window } });
  h.build.onSettled("bot", THREAD);
  await quiet();
  await h.build.idle();
  expect(h.appended).toHaveLength(1);
  h.rows.push(...fillers(13, 15));
  h.task.nativePrompt = { cursor: "s1", first: 11_254, last: 118_622, growth: 68_400, window };
  h.generateText.mockClear();
  return h;
}

// C10n: a 100k override, and the next turn would pass Wink's point.
const nearPoint = () => setup({
  messages: [...turn("plant", "remember"), ...turn("fill", harbor(22_800))],
  env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000" },
  nativePrompt: { cursor: "s1", first: 33_741, last: 58_114, growth: 24_373, window: { model: MODEL, tokens: 100_000 } },
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  for (const build of builds.splice(0)) build.dispose();
  closeMessageDb();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("native send path", () => {
  it.each([false, true])("dispatches Codex without waiting on slow summaries (building %s)", async building => {
    const h = codexReplay(75_000, 145_000, 5_000, { history: fillers(1, 9) });
    let finish!: (value: string) => void;
    const pending = new Promise<string>(resolve => { finish = resolve; });
    h.generateText.mockImplementation(() => pending);
    if (building) {
      h.build.onSettled("bot", THREAD);
      await vi.advanceTimersByTimeAsync(2_001);
      expect(h.generateText).toHaveBeenCalledOnce();
    }
    h.bot.busy = true;
    const started = Date.now();
    const sent = vi.fn();
    const send = h.send("save the new plan", true).then(result => { sent(); return result; });
    await vi.advanceTimersByTimeAsync(0);
    try {
      expect(sent).toHaveBeenCalledOnce();
      expect(Date.now()).toBe(started);
    } finally {
      finish("SUMMARY\nslow harbor decisions");
    }
    const { prepared } = await send;
    await h.build.idle();
    expect(h.generateText).toHaveBeenCalledTimes(building ? 1 : 0);
    expect(prepared.status).toBe("ready");
    // A good summary is preserved instead of overwritten by a stand-in.
    expect(prepared.compaction).toBeUndefined();
    expect(prepared.compactionId).toBe("saved");
    expect(prepared.transcript[0].text).toContain("The harbor plan is approved.");
    expect(h.appended).toEqual([]);
  });

  it("holds the previous summary only in the new parts and keeps covered text out of replay checks", async () => {
    const h = codexReplay(150_000, 190_000, 2_000);
    h.rows[0]!.text = "covered harbor record ".repeat(5_000);
    const writes = vi.spyOn(Map.prototype, "set");
    h.build.onSettled("bot", THREAD);
    await h.build.idle();
    const held = writes.mock.calls.find(([key, value]) => key === THREAD && value?.holdForReplay)?.[1];
    writes.mockRestore();
    expect(held).toBeDefined();
    expect(held.prefix.blocks).toHaveLength(1);
    expect(held.prefix.blocks[0].length).toBeLessThanOrEqual(64);
    expect(held.previousValue.length).toBeLessThanOrEqual(64);
    expect(JSON.stringify(held)).not.toContain("covered harbor record");
    expect(JSON.stringify(held).match(/The harbor plan is approved/g)).toHaveLength(1);
    expect(held.compaction.summary).toMatch(/^\[Summary part, up to [^\n]+\]\nThe harbor plan is approved\.\n\n\[Summary part, [^\n]+\]\nthe harbor decisions$/);
  });

  it.each([
    ["room Stop", "  if (!lane && store.bot(botId)?.busy)", "\n}"],
    ["chat dispatch failure", '      if (!lane) {\n        store.setActivity(bot.id, "idle");\n        clearSendRunning(bot.id);\n      }\n      opts?.onDispatchError', "\n    } finally {"],
    ["room dispatch failure", "  if (!member && store.group(group.id)?.busyBotId === bot.id) {\n    groupSpeakers.delete(threadId);", "\n  if (cut) {"],
    ["chat preparation fails", "    turnStartClaims.delete(botId);", "\n  }\n}"],
    ["a stopped room releases the driver", "    releaseTurnStart();\n    releaseLane();", "\n    const now ="],
  ])("resumes a repaired chat after %s", async (_reason, first, last) => {
    const h = codexReplay(150_000, 190_000, 2_000);
    h.bot.busy = true;
    h.build.repairResolved(h.bot.id, THREAD);
    expect(h.build.inflight(THREAD)).toBe(false);
    const start = source.indexOf(first);
    expect(start).toBeGreaterThan(0);
    const settledAt = source.indexOf("  const settled = () => queueMicrotask(");
    const settled = source.slice(settledAt, source.indexOf("\n  });", settledAt) + 6);
    const release = new Function("scope", `with (scope) { ${settled} ${source.slice(start, source.indexOf(last, start))} }`);
    const noop = () => {};
    const idle = () => { h.bot.busy = false; };
    release({
      summaryBuild: h.build, preparingSends: new Map(), restBack: { onSettled: noop }, bot: h.bot, botId: h.bot.id, threadId: "other", group: { id: "room" }, groupSpeakers: new Map(), groupLines: { busy: () => undefined }, freed: false,
      store: { bot: () => h.bot, group: () => ({ busyBotId: h.bot.id }), messagesFor: () => [], patchGroup: idle, setActivity: idle },
      turnStartClaims: { delete: idle }, releaseTurnStart: noop, drainWaitingOn: vi.fn(), commsBus: {}, approvalBus: {}, runDelegatedTurn: vi.fn(), releaseLane: idle, slot: "other", botHasActiveTurn: () => h.bot.busy, continueQueuedDrainIfIdle,
      applyPendingModel, lane: false, member: undefined, outcome: "dispatch_failed", keepRoomTurnInstruction: true, messagesAtStart: 0, turnAddedMessage: () => false, showToolCallsEnabled: () => false, cfg: {},
      opts: {}, clearSendRunning: noop, drainQueuedSends: noop, paneWake: { settled: noop }, drainConnectorResumes: noop, drainSecretResumes: noop,
    });
    await Promise.resolve();
    await h.build.idle();
    expect(h.bot.busy).toBe(false);
    expect(h.generateText).toHaveBeenCalledOnce();
    expect((await h.send("x".repeat(8_961))).prepared.compaction).toBeUndefined();
    expect(h.generateText).toHaveBeenCalledOnce();
  });

  it.each([
    { reason: "the request exceeds replay room", first: 150_000, last: 190_000, growth: 2_000, room: 1_800 },
    { reason: "the session must recycle", first: 75_000, last: 145_000, growth: 5_000, room: 43_800 },
    { reason: "the turn is recovering", first: 75_000, last: 85_000, growth: 5_000, room: 103_800, recovering: true },
  ])("builds at settle when $reason", async ({ first, last, growth, room, recovering }) => {
    const h = codexReplay(first, last, growth);
    expect(compaction.codexResumeReplayRoom(h.task, "codex", h.task.lastModel)).toBe(room);
    h.build.onSettled("bot", THREAD);
    await h.build.idle();
    const callsAtSettle = h.generateText.mock.calls.length;
    const { prepared, codexHistory, requestTokens } = await h.send("x".repeat(8_961), recovering);
    if (!recovering) expect(requestTokens).toBe(3_000);
    expect(codexHistory).toBe(false);
    expect(callsAtSettle).toBe(1);
    expect(h.generateText).toHaveBeenCalledOnce();
    expect(prepared.compaction).toBeUndefined();
    expect(prepared.compactionId).toBe("summary-0");
  });

  it.each([
    { reason: "cursor loss" },
    { reason: "a handoff edit", rewind: true },
    { reason: "late recycle", recycle: true },
    { reason: "a live send without inspection", skipInspection: true },
  ])("reuses a held replay after a Claude handoff and $reason", async ({ rewind, recycle, skipInspection }) => {
    const h = await replayHandoff();
    const replay = { messages: h.rows, contextWindow: 1_000_000, nativeAt: 167_000 };
    const live = compaction.planCompaction({ ...replay, nativePrompt: h.task.nativePrompt });
    expect(compaction.fitsOnNativePrompt(live)).toBe(true);
    expect(compaction.planCompaction(replay).needed).toBe(true);
    if (!skipInspection) {
      h.build.onSettled("bot", THREAD);
      await h.build.idle();
    }
    const resume = recycle || skipInspection ? await h.send() : undefined;
    if (resume) expect(resume.summarySkipped).toBe(true);
    expect(h.appended).toHaveLength(0);
    expect(h.generateText).not.toHaveBeenCalled();
    if (rewind) {
      h.rows.at(-2)!.text = "switch and continue";
      h.bot.rewound = true;
    } else if (!recycle) {
      h.task.resumeCursors = {};
      h.task.resumeSeed = undefined;
    }
    const prepared = recycle ? await resume.overflow("continue", true) : (await h.send()).prepared;
    expect(h.generateText.mock.calls.length).toBe(0);
    expect(prepared.compaction).toBeUndefined();
    expect(prepared.compactionId).toBe("summary-0");
    expect(h.appended).toHaveLength(1);
  });

  it.each([
    { threshold: "turn 61", reading: "current" },
    { threshold: "turn 61 with no prompt reading", reading: "missing" },
    { threshold: "turn 61 with a stale prompt reading", reading: "stale" },
    { threshold: "the native prompt threshold", turns: 3, replyTokens: 54_000, growth: 16_000, reading: "current" },
  ])("lands a summary during quiet after a handoff crosses $threshold", async (scenario) => {
    const h = await crossAfterHandoff(scenario);
    await quiet();
    await h.build.idle();
    const rowsBeforeSend = h.appended.length;
    const { prepared, summaryWaitMs } = await h.send();
    expect(h.generateText.mock.calls.length).toBe(0);
    expect(rowsBeforeSend).toBe(1);
    expect(h.build.nativeCycleBuilt(THREAD, undefined, null)).toBe(scenario.reading === "current");
    expect(summaryWaitMs).toBe(0);
    expect(prepared).toMatchObject({ status: "ready", compactionId: "summary-0" });
    expect(prepared.compaction).toBeUndefined();
    expect(h.appended).toHaveLength(1);
  });

  it.each(["before", "after", "oversize", "stay"])("checks the selected branch across quiet (%s)", async (when) => {
    const h = replayHistory(60, 20_000);
    const store = new Store(() => ({ instanceId: "codex", model: h.task.lastModel }));
    const { threadId } = store.createBot();
    for (const row of h.rows) store.appendMessage(threadId, row);
    const sibling = store.branchMessage(threadId, "u59", "alternate request")!;
    const load = () => h.rows.splice(0, h.rows.length, ...store.activePath(threadId));
    expect(store.setActiveLeaf(threadId, "u59")).toBe("b59");
    load();
    const count = h.rows.length;
    await h.handoffWithReplay(1_000_000);
    if (when === "oversize") h.rows.at(-1)!.text = harbor(155_000);
    for (const row of h.rows.slice(count)) store.appendMessage(threadId, row);
    load();
    const original = [...h.rows];
    h.build.onSettled("bot", THREAD);
    await h.build.idle();
    expect(h.build.inflight(THREAD)).toBe(true);
    expect(store.setActiveLeaf(threadId, sibling.id)).toBe(sibling.id);
    load();
    h.bot.rewound = true;
    const restore = () => {
      expect(store.setActiveLeaf(threadId, "u59")).toBe("switched");
      load();
      expect(h.rows).toEqual(original);
    };
    if (when === "before") restore();
    await quiet();
    await h.build.idle();
    expect(h.build.inflight(THREAD)).toBe(false);
    expect(h.appended).toHaveLength(when === "before" ? 1 : 0);
    const background = h.generateText.mock.calls.length;
    if (when === "after" || when === "oversize") restore();
    h.generateText.mockClear();
    const { prepared, summaryWaitMs } = await h.send("continue");
    expect(prepared.status).toBe("ready");
    expect(summaryWaitMs).toBe(0);
    expect([background, h.generateText.mock.calls.length]).toEqual([0, when === "oversize" ? 6 : when === "stay" ? 8 : 0]);
    expect(prepared.compaction?.previousCompactionId ?? prepared.compactionId).toBe(when === "stay" ? "saved" : "summary-0");
    expect(h.appended).toHaveLength(when === "oversize" ? 2 : 1);
    if (when !== "stay") expect(JSON.stringify(prepared.transcript)).not.toContain("alternate request");
  });

  it.each([
    { at: 1_999, cost: 1_000 },
    { at: 2_001, cost: 1_000 },
    { at: 1_999, cost: 8_000 },
    { at: 2_001, cost: 8_000 },
  ])("shares only the replay tail on cursor loss at $at ms with $cost ms calls", async ({ at, cost }) => {
    const h = await replayHandoff(60);
    h.rows.at(-1)!.text = harbor(155_000);
    const signals: AbortSignal[] = [];
    const calls: (() => void)[] = [];
    h.generateText.mockImplementation(async (_prompt: string, options?: { signal?: AbortSignal }) => {
      if (options?.signal) signals.push(options.signal);
      await new Promise<void>((resolve) => calls.push(resolve));
      return "SUMMARY\nmeasured reply";
    });
    h.build.onSettled("bot", THREAD);
    await h.build.idle();
    await vi.advanceTimersByTimeAsync(at);
    const active = at > 2_000;
    expect(calls).toHaveLength(active ? 1 : 0);
    h.task.resumeCursors = {};
    h.task.resumeSeed = undefined;
    h.bot.busy = true;
    const start = Date.now();
    const sending = h.send().then(({ prepared }) => ({ prepared, elapsed: Date.now() - start }));
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < calls.length; i++) {
      await vi.advanceTimersByTimeAsync(cost - (active && i === 0 ? 1 : 0));
      calls[i]!();
      await vi.advanceTimersByTimeAsync(0);
    }
    const { prepared, elapsed } = await sending;
    expect(prepared.status).toBe("ready");
    expect(elapsed).toBeLessThanOrEqual(6 * cost);
    expect(h.generateText).toHaveBeenCalledTimes(6);
    expect(signals).toHaveLength(active ? 6 : 0);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
    expect(h.appended).toHaveLength(active ? 1 : 2);
    const last = h.appended.at(-1)!.compaction;
    expect(last.previousCompactionId).toBe(active ? "saved" : "summary-0");
    expect(compaction.isFallbackSummary(last.summary)).toBe(false);
    expect(prepared.transcript[0].text).toContain("measured reply");
  });

  it.each([true, false])("finishes an oversized replay after cursor loss before settle (prompt available: %s)", async (reading) => {
    const h = await replayHandoff(60);
    h.rows.at(-1)!.text = harbor(155_000);
    h.task.resumeCursors = {};
    h.task.resumeSeed = undefined;
    if (!reading) h.task.nativePrompt = undefined;
    h.build.onSettled("bot", THREAD);
    await quiet();
    await h.build.idle();
    expect(h.generateText).toHaveBeenCalledTimes(6);
    expect(h.appended).toHaveLength(1);
    expect(h.build.nativeCycleBuilt(THREAD, undefined, null)).toBe(false);
    h.generateText.mockClear();
    const { prepared, summaryWaitMs } = await h.send();
    expect(summaryWaitMs).toBe(0);
    expect(prepared).toMatchObject({ status: "ready", compactionId: "summary-0" });
    expect(prepared.compaction).toBeUndefined();
    expect(h.generateText).not.toHaveBeenCalled();
    expect(h.appended).toHaveLength(1);
    expect(h.appended[0]!.compaction.previousCompactionId).toBe("saved");
  });

  it.each(["seed loss", "late recycle"].flatMap(reason => [
    { reason, cost: 1_000, at: 6_200 },
    { reason, cost: 8_000, at: 34_001 },
    { reason, cost: 16_000, at: 34_001 },
  ]))("finishes the same replay near the native limit on $reason at $at ms with $cost ms calls", async ({ reason, cost, at }) => {
    const h = await replayHandoff(60);
    h.record.text = "Keep the harbor plan";
    h.rows.at(-1)!.text = harbor(155_000);
    Object.assign(h.task.nativePrompt!, { last: 149_000, growth: 4_000 });
    const { calls, signals, finish } = holdReplayCalls(h);
    h.build.onSettled("bot", THREAD);
    await quiet();
    const completed = Math.floor((at - 2_000) / cost);
    for (let i = 0; i < completed; i++) await finish(cost);
    const partial = (at - 2_000) % cost;
    await vi.advanceTimersByTimeAsync(partial);
    expect(signals).toHaveLength(completed + 1);
    expect(h.appended).toHaveLength(0);
    h.bot.busy = true;
    if (reason === "seed loss") h.task.resumeSeed = undefined;
    const start = Date.now();
    const sending = h.send().then(async (sent) => {
      const prepared = reason === "late recycle" ? await sent.overflow("continue", true) : sent.prepared;
      return { prepared, skipped: sent.summarySkipped, elapsed: Date.now() - start };
    });
    await finish(cost - partial);
    while (calls.length) await finish(cost);
    const { prepared, skipped, elapsed } = await sending;
    expect(skipped).toBe(reason === "late recycle");
    expect(prepared).toMatchObject({ status: "ready", compactionId: "summary-0" });
    expect(prepared.compaction).toBeUndefined();
    expect(elapsed).toBe(2_000 + 6 * cost - at);
    expect(signals).toHaveLength(6);
    expect(signals.every(signal => !signal.aborted)).toBe(true);
    expect(h.generateText).toHaveBeenCalledTimes(6);
    expect(h.appended).toHaveLength(1);
    const saved = h.appended[0]!.compaction;
    expect(saved.previousCompactionId).toBe("saved");
    expect(saved.coveredThroughId).toBe("switched");
    expect(compaction.isFallbackSummary(saved.summary)).toBe(false);
    expect(prepared.transcript[0].text).toContain("kept ");
  });

  it.each([
    { at: 4_000, recycle: false },
    { at: 30_001, recycle: false },
    { at: 30_001, recycle: true },
  ])("keeps one replay across a launch at $at ms (late recycle $recycle)", async ({ at, recycle }) => {
    const h = replayHistory(60, 20_000);
    const selection = () => ({ instanceId: "claude", model: MODEL });
    const db = new Store(selection);
    const { threadId } = db.createBot();
    for (const row of h.rows) db.appendMessage(threadId, row);
    Object.assign(h.store, {
      activePath: () => db.activePath(threadId),
      activeLeaf: () => db.activeLeaf(threadId),
      messagesFor: () => db.messagesFor(threadId),
      appendMessage: (_id: string, row: Message) => db.appendMessage(threadId, row),
      appendCompaction: (_id: string, value: ContextCompactionV1) => db.appendCompaction(threadId, value),
    });
    await h.handoffWithReplay(1_000_000);
    db.appendMessage(threadId, message("switched", harbor(155_000), { role: "bot" }));
    h.record.text = "Keep the harbor plan";
    h.resolvedBotSelection.mockClear();
    const { calls, signals } = holdReplayCalls(h);
    h.build.onSettled("bot", THREAD);
    await vi.advanceTimersByTimeAsync(2_001);
    expect(calls).toHaveLength(1);
    h.bot.busy = true;
    if (!recycle) h.task.resumeSeed = undefined;
    const start = Date.now();
    const sending = h.send("continue").then(async sent => {
      const prepared = recycle ? await sent.overflow("continue", true) : sent.prepared;
      return { prepared, elapsed: Date.now() - start };
    });
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < calls.length; i++) {
      const due = (i + 1) * 8_000 - 1;
      if (at > Date.now() - start && at < due) {
        await vi.advanceTimersByTimeAsync(at - (Date.now() - start));
        db.appendMessage(threadId, { role: "bot", kind: "launch", text: "Started task in terminal" });
      }
      await vi.advanceTimersByTimeAsync(due - (Date.now() - start));
      calls[i]!();
      await vi.advanceTimersByTimeAsync(0);
    }
    const { prepared, elapsed } = await sending;
    closeMessageDb();
    const path = new Store(selection).activePath(threadId);
    const rows = path.filter(row => row.compaction);
    const saved = compaction.applicableCompaction(path);
    if (!saved || "unsupported" in saved) throw new Error("missing saved replay");
    expect(path.filter(row => row.kind === "launch")).toHaveLength(1);
    expect(elapsed).toBe(47_999);
    expect(h.resolvedBotSelection).toHaveBeenCalledTimes(2);
    expect(h.generateText).toHaveBeenCalledTimes(6);
    expect(signals).toHaveLength(6);
    expect(signals.every(signal => !signal.aborted)).toBe(true);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.compaction).toMatchObject({ coveredThroughId: "switched", previousCompactionId: "saved" });
    expect(saved.messageId).toBe(rows[1]!.id);
    expect(compaction.isFallbackSummary(saved.value.summary)).toBe(false);
    expect(prepared).toMatchObject({ status: "ready", compactionId: rows[1]!.id });
    expect(prepared.compaction).toBeUndefined();
  });

  it.each(["parked", "running"])("rejects a held quote changed while a native build is %s", async phase => {
    const h = nearPoint();
    const target = message("other", "original berth");
    h.rows[0]!.replyToId = target.id;
    h.store.messagesFor = () => [...h.rows, target];
    const { calls, finish } = holdReplayCalls(h);
    h.build.onSettled("bot", THREAD);
    await h.build.idle();
    expect(h.build.inflight(THREAD)).toBe(true);
    if (phase === "running") await quiet();
    target.text = "updated berth";
    if (phase === "parked") await quiet();
    while (calls.length) await finish(1);
    await h.build.idle();
    expect(h.generateText).toHaveBeenCalledTimes(phase === "running" ? 1 : 0);
    expect(h.appended).toHaveLength(0);
  });

  it.each(["changed", "unchanged", "two imports", "joined"])("checks a held quote on another branch (%s)", async change => {
    const h = replayHistory(60, 20_000);
    const store = new Store(() => ({ instanceId: "codex", model: h.task.lastModel }));
    const { id, threadId } = store.createBot();
    for (const row of h.rows) store.appendMessage(threadId, row);
    const target = store.branchMessage(threadId, "u0", "original berth")!;
    expect(store.setActiveLeaf(threadId, "u0")).toBe("b59");
    store.patchMessage(threadId, "u1", { replyToId: target.id });
    const pull = (text: string) => {
      const rows = store.messagesFor(threadId).map(row => row.id === target.id ? { ...row, text } : row);
      expect(store.adoptSyncedTask(id, store.taskByThread(id, threadId)!, rows, store.activeLeaf(threadId))).toBeTruthy();
    };
    pull("original berth");
    const path = store.activePath(threadId);
    expect(path.some(row => row.id === target.id)).toBe(false);
    h.rows.splice(0, h.rows.length, ...path);
    h.store.messagesFor = () => [...h.rows, store.row(threadId, target.id)!];
    const prompts: string[] = [];
    h.generateText.mockImplementation(async prompt => {
      prompts.push(prompt);
      return "SUMMARY\nkept " + createHash("sha256").update(prompt).digest("hex");
    });
    await h.handoffWithReplay(1_000_000);
    expect(prompts.some(prompt => prompt.includes("original berth"))).toBe(true);
    h.rows.at(-1)!.text = harbor(155_000);
    if (change === "changed") store.patchMessage(threadId, target.id, { text: "updated berth" });
    if (change === "unchanged") pull("original berth");
    const { calls, finish, signals } = holdReplayCalls(h);
    h.build.onSettled("bot", THREAD);
    await vi.advanceTimersByTimeAsync(2_001);
    h.task.resumeCursors = {};
    const waiting = change === "joined" ? h.send("continue") : undefined;
    await vi.advanceTimersByTimeAsync(0);
    if (change === "two imports") pull("updated berth");
    if (change === "joined") store.patchMessage(threadId, target.id, { text: "updated berth" });
    expect(store.activePath(threadId)).toEqual(path);
    while (calls.length) await finish(1);
    await h.build.idle();
    const sending = waiting ?? h.send("continue");
    await vi.advanceTimersByTimeAsync(0);
    while (calls.length) await finish(1);
    const { prepared } = await sending;
    expect(prepared.status).toBe("ready");
    const fresh = h.generateText.mock.calls.some(([prompt]) => prompt.includes("updated berth"));
    expect(fresh).toBe(change !== "unchanged");
    expect(h.generateText.mock.calls.some(([prompt]) => prompt.includes("original berth"))).toBe(false);
    if (change === "two imports" || change === "joined") expect(signals[0]!.aborted).toBe(true);
    expect(h.appended).toHaveLength(1);
    expect(h.appended[0]!.compaction.previousCompactionId).toBe("saved");
    expect(compaction.isFallbackSummary(h.appended[0]!.compaction.summary)).toBe(false);
    if (change === "unchanged") expect(signals).toHaveLength(6);
  });

  const harborPrefix = {
    previousCompactionId: "saved",
    summary: expect.stringMatching(/^\[Summary part, up to [^\n]+\]\nThe harbor plan is approved\.(?:\n\n\[Summary part, [^\n]+\]\nthe harbor decisions){4}$/),
  };

  it.each(["pin", "effort", "task"])("preserves the valid prefix and finishes inline after late invalidation by %s", async change => {
    const { h, bot } = await automaticReplay();
    const { calls, signals, finish } = holdReplayCalls(h);
    h.build.onSettled(bot.id, THREAD);
    await vi.advanceTimersByTimeAsync(2_001);
    h.bot.busy = true;
    h.task.resumeCursors = {};
    const sending = h.send("continue");
    await finish(7_999);
    await finish(8_000);
    await finish(8_000);
    await vi.advanceTimersByTimeAsync(7_999);
    expect(signals).toHaveLength(4);
    if (change === "task") h.record.text = "Change the harbor plan";
    if (change === "pin") bot.modelSelection = { ...bot.modelSelection, mode: "pinned" };
    if (change === "effort") bot.modelSelection = { ...bot.modelSelection, effort: "high" };
    await finish(1);
    // Late invalidation discards stale replay batches, lands the valid prefix, and runs a fresh inline summary.
    expect(calls.length).toBeGreaterThan(0);
    while (calls.length) await finish(1);
    const result = await sending;
    expect(signals[3]!.aborted).toBe(true);
    expect(h.appended[0]!.compaction).toMatchObject(harborPrefix);
    expect(h.appended).toHaveLength(2);
    expect(h.appended[1]!.compaction.previousCompactionId).toBe(h.appended[0]!.id);
    expect(compaction.isFallbackSummary(h.appended[1]!.compaction.summary)).toBe(false);
    expect(result.dispatchFailed).toBeUndefined();
    expect(result.prepared.status).toBe("ready");
  });

  it("preserves the prefix and runs on it if the fresh call fails after late invalidation", async () => {
    const { h, bot } = await automaticReplay();
    const { finish } = holdReplayCalls(h);
    h.build.onSettled(bot.id, THREAD);
    await quiet();
    h.bot.busy = true;
    h.task.resumeCursors = {};
    const sending = h.send("continue");
    await vi.advanceTimersByTimeAsync(0);
    h.record.text = "Change the harbor plan";
    h.generateText.mockRejectedValueOnce(new Error("summary unavailable"));
    await finish(30_000);
    const result = await sending;
    expect(h.generateText).toHaveBeenCalledTimes(2);
    expect(h.generateText).toHaveBeenLastCalledWith(expect.stringContaining(h.record.text));
    expect(h.appended).toHaveLength(1);
    expect(h.appended[0]!.compaction).toMatchObject(harborPrefix);
    expect(result.dispatchFailed).toBeUndefined();
    expect(result.prepared.status).toBe("ready");
    expect(result.prepared.compaction).toBeUndefined();
    expect(result.prepared.compactionId).toBe(h.appended[0]!.id);
    expect(result.prepared.transcript[0].text).toContain("the harbor decisions");
  });

  it.each(["reference", "provider", "generation", "message", "task", "reserve"])("stops joined replay on a changed %s", async change => {
    const h = await replayHandoff(60);
    const target = message("off-path", "first berth");
    h.store.messagesFor = () => [...h.rows, target];
    Object.assign(h.rows.at(-1)!, { replyToId: target.id, text: harbor(155_000) });
    h.record.text = "First task";
    let finish!: () => void;
    let signal: AbortSignal | undefined;
    h.generateText.mockImplementationOnce(async (_prompt: string, options?: { signal?: AbortSignal }) => {
      signal = options?.signal;
      await new Promise<void>(resolve => { finish = resolve; });
      return "SUMMARY\nobsolete";
    });
    h.build.onSettled("bot", THREAD);
    await vi.advanceTimersByTimeAsync(2_001);
    h.bot.busy = true;
    h.task.resumeSeed = undefined;
    const sending = h.send();
    await vi.advanceTimersByTimeAsync(0);
    expect(signal?.aborted).toBe(false);
    if (change === "reference") target.text = "other berth";
    if (change === "provider") h.registry.get.mockReturnValue({ ...h.instance, generateText: vi.fn(async () => "SUMMARY\nnew") });
    if (change === "generation") Object.assign(h.instance, { account: { generation: 2 } });
    if (change === "message") h.rows.push(message("extra", "new instruction"));
    if (change === "reserve") h.rows.push(message("note", "reserved work", { kind: "note", role: "bot" }));
    if (change === "task") h.record.text = "Other task";
    finish();
    const { prepared } = await sending;
    expect(signal?.aborted).toBe(true);
    expect(prepared.status).toBe("ready");
    expect(h.appended[0]!.compaction.coveredThroughId).not.toBe("switched");
    if (change === "reference") expect(h.generateText.mock.calls.slice(1).some(([p]) => p.includes("other berth"))).toBe(true);
    if (change === "reserve") expect(planPaneDelivery(h.rows, new Set(), {}, 1_000_000).reserveTokens).toBeGreaterThan(0);
  });

  it.each([33_999, 34_001, 51_000])("keeps an active replay across a sibling save until +%i ms", async at => {
    const { h, bot, patchBot, select, choice } = await automaticReplay();
    Object.assign(h.task.nativePrompt!, { last: 149_000, growth: 4_000 });
    const { calls, signals, finish } = holdReplayCalls(h);
    const start = Date.now();
    const remaining = (time: number) => start + time - Date.now();
    let due = 10_000;
    const respond = async () => {
      await finish(remaining(due));
      due += 8_000;
    };
    h.build.onSettled(bot.id, THREAD);
    await quiet();
    while (due < 30_001) await respond();
    await vi.advanceTimersByTimeAsync(remaining(30_001));
    const sibling = { threadId: "other", lastInstanceId: "claude", lastModel: "claude-sonnet-5-6" };
    await select(bot, sibling);
    while (due < at && calls.length) await respond();
    await vi.advanceTimersByTimeAsync(remaining(at));
    expect(bot.modelSelection.model).toBe(sibling.lastModel);
    expect(patchBot).toHaveBeenCalledOnce();
    expect(signals[0]!.aborted).toBe(false);
    if (at < 51_000) h.task.resumeCursors = {};
    expect(await select(bot, h.task)).toEqual(choice);
    const sending = h.send(at < 51_000 ? "continue" : "Check the dock");
    while (calls.length) await respond();
    const { prepared, summaryWaitMs } = await sending;
    expect(summaryWaitMs).toBe(Math.max(0, 50_000 - at));
    expect(prepared).toMatchObject({ status: "ready", compactionId: "summary-0" });
    expect(h.generateText).toHaveBeenCalledTimes(6);
    expect(signals).toHaveLength(6);
    expect(h.appended).toHaveLength(1);
    expect(h.appended[0]!.compaction).toMatchObject({ previousCompactionId: "saved", coveredThroughId: "switched" });
    expect(compaction.isFallbackSummary(h.appended[0]!.compaction.summary)).toBe(false);
    expect(patchBot).toHaveBeenCalledTimes(2);
  });

  it.each([1, 6])("rechecks an explicit pick after replay response %i", async batch => {
    const { h, bot } = await automaticReplay();
    const { calls, finish } = holdReplayCalls(h);
    vi.spyOn(summaryRepair, "logSummaryCall").mockImplementation((_, record) => {
      if (record.batch === batch) bot.modelSelection = { ...bot.modelSelection, mode: "pinned" };
    });
    h.build.onSettled(bot.id, THREAD);
    await quiet();
    while (calls.length) await finish(8_000);
    await h.build.idle();
    expect(bot.modelSelection.mode).toBe("pinned");
    expect(h.generateText).toHaveBeenCalledTimes(batch);
    expect(h.appended).toHaveLength(0);
  });

  it.each(["delete", "switch branch"])("cancels a waiting send when its path disappears (%s)", async action => {
    const h = await replayHandoff(60);
    h.rows.at(-1)!.text = harbor(155_000);
    const { calls, finish } = holdReplayCalls(h);
    h.build.onSettled("bot", THREAD);
    await quiet();
    await finish(8_000);
    h.task.resumeSeed = undefined;
    const sending = h.send("continue");
    await vi.advanceTimersByTimeAsync(0);
    h.rows.length = 0;
    if (action === "delete") {
      Object.assign(h.store, { taskByThread: () => undefined });
      h.build.forgetThread(THREAD);
    } else {
      h.rows.push(message("other", "Other version"));
      h.bot.rewound = true;
    }
    while (calls.length) await finish(8_000);
    expect(await sending).toMatchObject({ cancelled: true });
    expect(h.appended).toHaveLength(0);
    expect(h.generateText).toHaveBeenCalledTimes(2);
  });

  it.each(["delete", "switch and delete", "delete during reload", "switch"])("checks the claimed task after provider lookup (%s)", async action => {
    const choice = () => ({ instanceId: "claude", model: MODEL, mode: "automatic" as const });
    const store = new Store(choice);
    const bot = store.createBot();
    const { id, threadId } = bot;
    const other = store.createTask(id, "Remaining", false)!;
    const engine = { instanceId: "alternate", driverKind: "claudeAgent", defaultModel: MODEL, available: true, authenticated: true, capabilities: {} };
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const reload = action === "delete during reload";
    const scope = {
      webhook: false, ...selectionDeps, store, registry: { get: (key: string) => key === engine.instanceId ? engine : undefined },
      describeInstances: vi.fn(async () => { if (!reload) await delayed; return [engine]; }),
      automaticCandidate: () => engine, rememberAutomaticAvailability: vi.fn(),
    };
    const begin = source.indexOf("  const task = store.taskByThread(botId, threadId);", source.indexOf("async function startClaimedTurn("));
    const selection = source.indexOf("\n  const selection =", begin);
    expect(selection).toBeGreaterThan(begin);
    const beforeRoot = source.slice(begin, source.indexOf("  await engineReady(", begin)) +
      source.slice(selection, source.indexOf("  let rootId = rootForStart", selection));
    const claim = new Function("scope", "with (scope) { return (async () => {" + ts.transpile(beforeRoot, { target: ts.ScriptTarget.ESNext }) + "return { userMessage }; })(); }");
    const wait = vi.fn(async () => { if (reload) await delayed; });
    const sending = claim({
      currentTurnEpoch: () => 0, epoch: 0, isSendCancelled: () => false, commsDepth: 0, lane: false, turnKey: id,
      ...scope, bot, threadId, botId: id, text: "New instruction", opts: { threadId }, switched: false, resolvedBotSelection: runSelector(scope),
      markChatLatency: vi.fn(), broadcast: vi.fn(), providerReload: { wait }, startingHolds: new Map(), workStarts: new Map(), hostShutdownStarted: false,
      accountRuntime: { holdStarting: vi.fn() }, startedTurn, turnStartedByUser: () => true, OFFICIAL_CODEX_PROVIDER,
      // the send reads the task record before its line is saved
      taskPacketForWrite: (thread: string) => store.taskPacket(thread),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(scope.describeInstances).toHaveBeenCalledOnce();
    expect(wait).toHaveBeenCalledTimes(reload ? 1 : 0);
    if (action.startsWith("switch")) store.switchTask(id, other.threadId);
    if (action !== "switch") expect(store.deleteTask(id, threadId)).toBeTruthy();
    const before = bot.modelSelection;
    release();
    const result = await sending;
    closeMessageDb();
    const reopened = new Store(choice);
    expect(reopened.messagesFor(other.threadId)).toEqual([]);
    if (action === "switch") {
      expect(reopened.messagesFor(threadId).at(-1)?.text).toBe("New instruction");
      expect(reopened.bot(id)!.modelSelection.instanceId).toBe(engine.instanceId);
    } else {
      expect(reopened.bot(id)!.modelSelection).toEqual(before);
      expect(reopened.taskByThread(id, threadId)).toBeUndefined();
      expect(reopened.messagesFor(threadId)).toEqual([]);
      expect(result.cancelled).toBe(true);
      expect(scope.rememberAutomaticAvailability).toHaveBeenCalledTimes(reload ? 1 : 0);
    }
  });

  it.each([2_001, 34_001])("joins replay when a send saves the automatic choice at %i ms", async at => {
    const { h, bot, patchBot, select, choice } = await automaticReplay();
    const { calls, signals, finish } = holdReplayCalls(h);
    h.build.onSettled(bot.id, THREAD);
    await h.build.idle();
    const sibling = { threadId: "other", lastInstanceId: "claude", lastModel: "claude-sonnet-5-6" };
    await select(bot, sibling);
    await quiet();
    const completed = Math.floor((at - 2_000) / 8_000);
    for (let i = 0; i < completed; i++) await finish(8_000);
    await vi.advanceTimersByTimeAsync(1);
    expect(signals).toHaveLength(at === 2_001 ? 1 : 5);
    expect(bot.modelSelection.model).toBe(sibling.lastModel);
    h.bot.busy = true;
    h.task.resumeCursors = {};
    expect(await select(bot, h.task)).toEqual(choice);
    expect(bot.modelSelection).toEqual(choice);
    expect(patchBot).toHaveBeenCalledTimes(2);
    const sending = h.send("continue");
    await finish(7_999);
    while (calls.length) await finish(8_000);
    const { prepared, summaryWaitMs } = await sending;
    expect(h.generateText).toHaveBeenCalledTimes(6);
    expect(signals).toHaveLength(6);
    expect(signals.every(signal => !signal.aborted)).toBe(true);
    expect(summaryWaitMs).toBe(at === 2_001 ? 47_999 : 15_999);
    expect(h.appended).toHaveLength(1);
    expect(h.appended[0]!.compaction).toMatchObject({ previousCompactionId: "saved", coveredThroughId: "switched" });
    expect(compaction.isFallbackSummary(h.appended[0]!.compaction.summary)).toBe(false);
    expect(prepared).toMatchObject({ status: "ready", compactionId: "summary-0" });
  });

  it.each(["initial", "after response", "new selection"])("cannot change selection after replay task deletion (%s)", async phase => {
    const h = replayHistory(60, 20_000);
    const automatic = () => ({ instanceId: "claude", model: MODEL, mode: "automatic" as const });
    const store = new Store(automatic);
    const bot = store.createBot({ modelSelection: { instanceId: "codex", model: h.task.lastModel, mode: "pinned" } });
    const { id, threadId } = bot;
    store.createTask(id, "Remaining", false);
    for (const row of h.rows) store.appendMessage(threadId, row);
    const task = store.taskByThread(id, threadId)!;
    Object.assign(task, h.task);
    let unavailable = false;
    let finish!: () => void;
    let signal: AbortSignal | undefined;
    const engine = {
      ...h.instance, instanceId: "claude", driverKind: "claudeAgent", models: { options: [{ id: MODEL, contextWindow: 1_000_000 }] },
      generateText: vi.fn(async (_prompt: string, options: { signal: AbortSignal }) => {
        signal = options.signal;
        await new Promise<void>(resolve => { finish = resolve; });
        return "SUMMARY\npartial";
      }),
    };
    const candidate = (instanceId: string) => ({ instanceId, driverKind: "claudeAgent", defaultModel: MODEL, available: true, capabilities: {} });
    let release!: () => void;
    const catalog = new Promise<void>(resolve => { release = resolve; });
    const describeInstances = vi.fn(async () => { await catalog; return [candidate("alternate")]; });
    const scope = {
      ...selectionDeps, store, describeInstances,
      registry: { get: (key: string) => key === "codex" ? h.instance : key === "claude" && unavailable ? undefined : engine },
      liveAutomaticCandidate: () => candidate("claude"),
      automaticCandidate: (entry: ReturnType<typeof candidate>) => entry,
      rememberAutomaticAvailability: vi.fn(),
    };
    const resolvedBotSelection = runSelector(scope);
    const build: SummaryBuild = runBuild({
      ...scope, ...compaction, ...turnContext, createSummaryBuild, resolvedBotSelection, summaryInstance, planPaneDelivery, summaryRepair: undefined,
      cfg: {}, process: { env: {} }, instanceConfigs: () => ({ claude: { environment: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000" } } }),
      botHasActiveTurn: () => false, taskPacketForWrite: () => null,
    });
    builds.push(build);
    build.onSettled(id, threadId);
    await build.idle();
    expect(h.generateText).toHaveBeenCalled();
    build.allowAppend(threadId);
    store.patchBot(id, { modelSelection: automatic() });
    Object.assign(task, { lastInstanceId: "claude", lastModel: MODEL, resumeCursors: { claude: "s2" },
      nativePrompt: { cursor: "s2", first: 120_000, last: 121_000, growth: 1_000, window: { model: MODEL, tokens: 1_000_000 } } });
    store.appendMessage(threadId, { role: "user", kind: "text", text: "switch" });
    store.appendMessage(threadId, { role: "bot", kind: "text", text: harbor(155_000) });
    const patch = vi.spyOn(store, "patchBot");
    const append = vi.spyOn(store, "appendMessage");
    const selected = { instanceId: "other", model: MODEL, mode: "pinned" as const };
    unavailable = phase === "initial";
    build.onSettled(id, threadId);
    await vi.advanceTimersByTimeAsync(2_001);
    if (phase === "initial") expect(describeInstances).toHaveBeenCalledOnce();
    else {
      expect(engine.generateText).toHaveBeenCalledOnce();
      if (phase === "new selection") {
        store.patchBot(id, { modelSelection: selected });
        patch.mockClear();
      } else unavailable = true;
      finish();
      await vi.advanceTimersByTimeAsync(0);
      if (phase === "new selection") expect(signal?.aborted).toBe(true);
      expect(engine.generateText).toHaveBeenCalledOnce();
    }
    expect(store.deleteTask(id, threadId)).toBeTruthy();
    await build.idle();
    expect(build.inflight(threadId)).toBe(false);
    if (phase !== "initial") expect(signal?.aborted).toBe(true);
    release();
    await vi.advanceTimersByTimeAsync(0);
    closeMessageDb();
    const reopened = new Store(automatic);
    expect(reopened.bot(id)!.modelSelection).toEqual(phase === "new selection" ? selected : automatic());
    expect(reopened.taskByThread(id, threadId)).toBeUndefined();
    expect(reopened.messagesFor(threadId)).toEqual([]);
    expect(patch).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect(describeInstances).toHaveBeenCalledTimes(phase === "initial" ? 1 : 0);
  });

  it.each(["task", "late task", "late exclusion", "exclusion while waiting"])("rejects an incompatible running tail after a change to the %s", async (change) => {
    const h = await replayHandoff(60);
    h.record.text = "Original task";
    h.rows.at(-1)!.text = harbor(155_000);
    let signal: AbortSignal | undefined;
    let finish!: () => void;
    h.generateText.mockImplementationOnce(async (_prompt: string, options?: { signal?: AbortSignal }) => {
      signal = options?.signal;
      await new Promise<void>(resolve => { finish = resolve; });
      return "SUMMARY\nobsolete decisions";
    }).mockImplementation(async prompt => prompt.includes("Revised task") ? "SUMMARY\nrevised decisions" : "SUMMARY\ncurrent decisions");
    h.build.onSettled("bot", THREAD);
    await vi.advanceTimersByTimeAsync(2_001);
    expect(h.generateText).toHaveBeenCalledOnce();
    h.bot.busy = true;
    const late = change !== "task";
    if (!late) h.task.resumeSeed = undefined;
    const resume = late ? await h.send() : undefined;
    const waiting = change === "exclusion while waiting";
    if (change === "late exclusion") resume.skipTranscript.add("switched");
    else if (!waiting) h.record.text = "Revised task";
    const start = Date.now();
    const sending = (late ? resume.overflow("continue", true) : h.send().then(sent => sent.prepared))
      .then((prepared: compaction.PreparedModelContext) => ({ prepared, elapsed: Date.now() - start }));
    if (waiting) {
      await vi.advanceTimersByTimeAsync(0);
      expect(signal?.aborted).toBe(false);
      resume.skipTranscript.add("switched");
    }
    await vi.advanceTimersByTimeAsync(999);
    finish();
    const { prepared, elapsed } = await sending;
    expect(signal?.aborted).toBe(true);
    expect(elapsed).toBe(waiting ? 999 : 0);
    expect(prepared.status).toBe("ready");
    expect(JSON.stringify(prepared)).not.toContain("obsolete decisions");
    expect(h.appended[0]!.compaction.coveredThroughId).not.toBe("switched");
    if (change === "late exclusion" || waiting) {
      expect(h.generateText).toHaveBeenCalledOnce();
      expect(h.appended).toHaveLength(1);
    } else {
      expect(h.generateText).toHaveBeenCalledTimes(7);
      expect(h.generateText.mock.calls.slice(1).every(([prompt]) => prompt.includes("Revised task"))).toBe(true);
      expect(JSON.stringify(prepared)).toContain("revised decisions");
    }
  });

  it.each(["live", "lost seed", "late recycle"])("handles a running replay tail on %s", async (mode) => {
    const h = await replayHandoff(60);
    h.rows.at(-1)!.text = harbor(155_000);
    let finish!: () => void;
    h.generateText.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return "SUMMARY\nthe first part";
    });
    h.build.onSettled("bot", THREAD);
    await h.build.idle();
    await vi.advanceTimersByTimeAsync(2_001);
    expect(h.generateText).toHaveBeenCalledOnce();
    h.bot.busy = true;
    if (mode === "lost seed") h.task.resumeSeed = undefined;
    const start = Date.now();
    const sending = h.send().then(async (send) => {
      const prepared = mode === "late recycle" ? await send.overflow("continue", true) : send.prepared;
      return { prepared, skipped: send.summarySkipped, elapsed: Date.now() - start };
    });
    await vi.advanceTimersByTimeAsync(500);
    finish();
    const { prepared, skipped, elapsed } = await sending;
    await h.build.idle();
    expect(skipped).toBe(mode !== "lost seed");
    expect(elapsed).toBe(mode === "live" ? 0 : 500);
    expect(prepared.status).toBe("ready");
    expect(prepared.compaction).toBeUndefined();
    if (mode !== "live") expect(prepared.compactionId).toBe("summary-0");
    expect(h.generateText).toHaveBeenCalledTimes(6);
    expect(h.appended).toHaveLength(1);
  });

  it("keeps a seeded resume immediate after the background tail fails", async () => {
    const h = await replayHandoff(60);
    h.rows.at(-1)!.text = harbor(155_000);
    h.generateText.mockRejectedValueOnce(new Error("unavailable"));
    h.build.onSettled("bot", THREAD);
    await quiet();
    await h.build.idle();
    expect(h.generateText).toHaveBeenCalledOnce();
    h.generateText.mockClear();
    const { prepared, summaryWaitMs } = await h.send();
    expect(prepared.status).toBe("ready");
    expect(summaryWaitMs).toBe(0);
    expect(h.generateText).not.toHaveBeenCalled();
    h.task.resumeSeed = undefined;
    const forced = await h.send();
    expect(forced.prepared.status).toBe("ready");
    expect(h.generateText).toHaveBeenCalledTimes(6);
    expect(h.appended).toHaveLength(2);
  });

  it.each(["new cursor", "stale reading", "lost cursor"])("does not mark a different native cycle after quiet (%s)", async (change) => {
    const h = await crossAfterHandoff();
    if (change === "new cursor") h.task.resumeCursors.claude = "another";
    if (change === "stale reading") h.task.nativePrompt!.last += 100;
    if (change === "lost cursor") h.task.resumeCursors = {};
    await quiet();
    await h.build.idle();
    expect(h.appended).toHaveLength(1);
    expect(h.build.nativeCycleBuilt(THREAD, undefined, null)).toBe(false);
    expect(h.generateText).not.toHaveBeenCalled();
  });

  it("builds a replacement when the held summary leaves the replay over budget at turn 61", async () => {
    const h = await crossAfterHandoff({ reply: harbor(155_000) });
    await quiet();
    await h.build.idle();
    expect(h.generateText).toHaveBeenCalled();
    expect(h.appended).toHaveLength(1);
    h.generateText.mockClear();
    h.task.resumeCursors = {};
    h.task.resumeSeed = undefined;
    const { prepared } = await h.send();
    expect(h.generateText.mock.calls.length).toBe(0);
    expect(prepared.compactionId).toBe("summary-0");
    expect(prepared.compaction).toBeUndefined();
  });

  it("keeps the covered history if the cursor is lost before a larger replacement starts", async () => {
    const h = await crossAfterHandoff({ reply: harbor(155_000) });
    h.task.resumeCursors = {};
    h.task.resumeSeed = undefined;
    const { prepared, summaryWaitMs } = await h.send();
    expect(summaryWaitMs).toBe(0);
    expect(prepared.compaction?.previousCompactionId).toBe("summary-0");
    await quiet();
    await h.build.idle();
    expect(h.appended).toHaveLength(2);
  });

  it.each(["cursor loss", "late recycle"])("keeps the replay usable on %s before turn 61 goes quiet", async (reason) => {
    const h = await crossAfterHandoff();
    if (reason === "cursor loss") {
      h.task.resumeCursors = {};
      h.task.resumeSeed = undefined;
    }
    const sent = await h.send();
    const prepared = reason === "late recycle" ? await sent.overflow("continue", true) : sent.prepared;
    await quiet();
    await h.build.idle();
    expect(h.generateText.mock.calls.length).toBe(0);
    expect(prepared.compactionId).toBe("summary-0");
    expect(prepared.compaction).toBeUndefined();
    expect(h.appended).toHaveLength(1);
  });

  it.each(["inspection", "settle"])("rejects a later build across a worker note after %s discards a fitting replay", async (when) => {
    const history = Array.from({ length: 58 }, (_, i) => turn(`t${i}`, "keep going")).flat();
    history[1]!.text = harbor(70_000);
    const h = codexReplay(60_000, 85_000, 1_000, { history, catalog: 128_000 });
    await h.handoffWithReplay(200_000);
    for (const n of [60, 61]) {
      if (n === 61 || when === "inspection") {
        h.build.onSettled("bot", THREAD);
        await h.build.idle();
      }
      await h.send();
      h.rows.push(message(`b${n}`, "noted", { role: "bot" }));
    }
    expect(h.appended).toHaveLength(0);
    expect(h.generateText).not.toHaveBeenCalled();
    h.generateText.mockImplementationOnce(async () => {
      h.rows.push(message("note", "[pane 1] worker output", { kind: "note" }));
      return "SUMMARY\nthe harbor decisions";
    });
    h.build.onSettled("bot", THREAD);
    await h.build.idle();
    expect(h.generateText).toHaveBeenCalled();
    expect(h.appended).toHaveLength(0);
  });

  it("keeps replaying while small requests fit, then uses the one settled build", async () => {
    const h = codexReplay(150_000, 190_000, 2_000);
    h.build.onSettled("bot", THREAD);
    await h.build.idle();
    for (const id of ["first", "second"]) {
      const { prepared, codexHistory } = await h.send();
      expect(codexHistory).toBe(true);
      expect(prepared.compactionId).toBe("saved");
      h.rows.push(message(id, "noted", { role: "bot" }));
      h.build.onSettled("bot", THREAD);
      await h.build.idle();
      expect(h.appended).toHaveLength(0);
    }
    const { prepared } = await h.send("x".repeat(8_961));
    expect(prepared.compaction).toBeUndefined();
    expect(prepared.transcript.at(-1).text).toBe("noted");
    expect(h.generateText).toHaveBeenCalledOnce();
  });

  it.each([true, false])("keeps typed values on late Codex overflow and uses only a finished build (finished: %s)", async (finished) => {
    const h = codexReplay(110_000, 142_000, 50_000);
    h.rows[2] = message("t0-u", "Send it to crew@example.test");
    const started = deferred<void>();
    const summary = deferred<string>();
    if (!finished) h.generateText.mockImplementationOnce(() => {
      started.resolve();
      return summary.promise;
    });
    h.build.onSettled("bot", THREAD);
    if (finished) await h.build.idle();
    else await started.promise;
    const { prepared, codexHistory, replayRoom, overflow, summarySkipped } = await h.send();
    expect(codexHistory).toBe(true);
    expect(summarySkipped).toBe(false);
    expect(prepared.replaySummary.compaction.summary).toContain("crew@example.test");
    const requestText = "x".repeat(9_000);
    expect(compaction.estimateContextTokens([{ text: requestText }])).toBeGreaterThan(replayRoom);
    const sending = overflow(requestText);
    const compacted = await sending;
    if (finished) expect(compacted.compaction).toBeUndefined();
    else {
      expect(compacted.compaction).toBeUndefined();
      expect(compacted.compactionId).toBe("saved");
      summary.resolve("SUMMARY\nlate decisions");
      await h.build.idle();
      expect(h.appended).toHaveLength(0);
    }
    expect(compacted.transcript[0].text).toContain("crew@example.test");
    expect(h.generateText).toHaveBeenCalledOnce();
  });

  it.each(["more turns", "covered edit"])("refreshes a held replay summary after %s", async (change) => {
    const h = codexReplay(150_000, 190_000, 2_000);
    h.build.onSettled("bot", THREAD);
    await h.build.idle();
    if (change === "covered edit") h.rows[2] = message("t0-u", "use the new harbor plan");
    else h.rows.push(...Array.from({ length: 40 }, (_, i) => turn(`later${i}`, "continue")).flat());
    h.rows.push(...turn("latest", "keep going"));
    h.build.onSettled("bot", THREAD);
    await h.build.idle();
    expect(h.generateText).toHaveBeenCalledTimes(2);
    if (change === "covered edit") expect(h.generateText.mock.calls[1]![0]).toContain("new harbor plan");
    const { prepared } = await h.send("x".repeat(8_961));
    expect(prepared.compaction).toBeUndefined();
    expect(h.appended).toHaveLength(1);
  });

  it("matches the base summary and replay prompt for a settled fixture chat", async () => {
    const zone = process.env.TZ;
    process.env.TZ = "UTC";
    try {
      vi.setSystemTime(new Date("2026-11-19T12:00:00Z"));
      const h = setup({ messages: [
        ...turn("memory", "Remember that the blue crate stays at the harbor."),
        ...Array.from({ length: 69 }, (_, index) => turn(`t${index}`, `request ${index}`)).flat(),
      ] });
      h.build.onSettled("bot", THREAD);
      await h.build.idle();
      const { prepared } = await h.send();
      expect(h.generateText).toHaveBeenCalledOnce();
      expect(prepared).toMatchObject({ status: "ready", compactionId: "summary-0" });
      const prompt = composeUserTurnPrompt("next request", { messages: h.store.activePath(), userName: "User", replayedTranscript: prepared.transcript });
      const output = { summaryPrompt: h.generateText.mock.calls[0]![0], summary: h.appended[0]!.compaction, transcript: prepared.transcript, prompt };
      const withoutIds = prepared.transcript.map(({ id: _, ...row }: turnContext.ReplayMessage) => row);
      expect(createHash("sha256").update(JSON.stringify({ ...output, transcript: withoutIds })).digest("hex")).toBe("09a08e266c0197aed04803ccde60e18c94fdfa594a06563fbfa4bce3945e29f4");
      expect(createHash("sha256").update(JSON.stringify(output)).digest("hex")).toMatchInlineSnapshot(`"a2c2c1ee21699d27fe94b67840586ab9c7bf6aaa7db236e9604fe89e63c8fcef"`);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it.each([false, true])("shares a projection per send revision (mid-send edit: %s)", async (edit) => {
    const h = setup({ messages: [] });
    const store = new Store(() => ({ instanceId: "claude", model: MODEL }));
    const threadId = edit ? "mid-send-edit" : "steady-send";
    const previous = store.appendMessage(threadId, { role: "bot", kind: "text", text: "previous reply" });
    vi.spyOn(h.store, "appendMessage").mockImplementation((_id, row) => store.appendMessage(threadId, row));
    vi.spyOn(h.store, "messagesFor").mockImplementation(() => store.messagesFor(threadId));
    const paths = vi.spyOn(h.store, "activePath").mockImplementation(() => store.activePath(threadId));
    const waiting = deferred<void>();
    const settled = deferred<number>();
    vi.spyOn(h.build, "settle").mockImplementationOnce(() => {
      waiting.resolve();
      return settled.promise;
    });

    const sending = h.send();
    await waiting.promise;
    if (edit) store.patchMessage(threadId, previous.id, { text: "updated reply" });
    settled.resolve(0);
    const { prepared } = await sending;

    expect(prepared.transcript.map((row: Message) => row.text)).toEqual([edit ? "updated reply" : "previous reply"]);
    expect(paths.mock.results).toHaveLength(2);
    const [before, after] = paths.mock.results.map(({ value }) => value);
    expect(before[0]).toBe(previous);
    if (edit) expect(after).not.toBe(before);
    else expect(after).toBe(before);
    expect(store.activePath(threadId)).toBe(after);
  });

  it("does not summarize or wait on the first send after Claude compacted", async () => {
    const h = await afterClaudeCompacted();
    expect(compaction.planCompaction({ messages: h.store.activePath(), contextWindow: 1_000_000, nativeAt: 967_000 })).toMatchObject({ needed: true, budgetTokens: 870_300 });
    const { prepared, summaryWaitMs } = await h.send();
    expect(prepared).toMatchObject({ status: "ready", compacted: true, compactionId: "summary-0" });
    expect(prepared.compaction).toBeUndefined();
    expect(summaryWaitMs).toBe(0);
    expect(h.generateText).not.toHaveBeenCalled();
    expect(h.appended).toHaveLength(1);
  });

  it("keeps what a rejected resume would replay inside the budget", async () => {
    const h = await afterClaudeCompacted();
    const { prepared } = await h.send();
    expect(compaction.estimateContextTokens(prepared.transcript)).toBeLessThanOrEqual(870_300);
    expect(prepared.transcript[0].text).toContain("the harbor decisions");
    expect(prepared.transcript.at(-2).text).toContain("the harbor lights");
    expect(prepared.transcript.at(-1).text).toBe("noted");
  });

  it("goes back to the estimate when a late recycle drops the session", async () => {
    const h = await afterClaudeCompacted();
    const { prepareContext } = await h.send();
    const late = await prepareContext(h.store.activePath(), 0);
    expect(late.compaction).toBeDefined();
    expect(h.generateText).toHaveBeenCalled();
  });

  it("still lets a near session's build land while the send skips it", async () => {
    const h = nearPoint();
    let finish!: (text: string) => void;
    h.generateText.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    h.build.onSettled("bot", THREAD);
    await quiet();
    await vi.waitFor(() => expect(h.generateText).toHaveBeenCalledOnce());
    const { prepared, summarySkipped, summaryWaitMs } = await h.send();
    expect(summarySkipped).toBe(true);
    expect(summaryWaitMs).toBe(0);
    expect(prepared.compaction).toBeUndefined();
    expect(h.generateText).toHaveBeenCalledOnce();
    finish("SUMMARY\nk10a");
    await h.build.idle();
    expect(h.appended).toHaveLength(1);
  });

  it("waits for the running build when the send cannot resume, so one call covers the history", async () => {
    const h = setup({
      messages: Array.from({ length: 70 }, (_, index) => turn(`t${index}`, `request ${index}`)).flat(),
      nativePrompt: { cursor: "s1", first: 11_254, last: 118_622, growth: 68_400, window: { model: MODEL, tokens: 1_000_000 } },
    });
    let finish!: (text: string) => void;
    h.generateText.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    h.build.onSettled("bot", THREAD);
    await quiet();
    await vi.waitFor(() => expect(h.generateText).toHaveBeenCalledOnce());
    h.task.resumeSeed = undefined;
    const sending = h.send();
    await Promise.resolve();
    finish("SUMMARY\nthe harbor decisions");
    const { prepared, summarySkipped } = await sending;
    expect(summarySkipped).toBe(false);
    expect(prepared).toMatchObject({ status: "ready", compactionId: "summary-0" });
    expect(prepared.compaction).toBeUndefined();
    expect(h.generateText).toHaveBeenCalledOnce();
    expect(h.appended).toHaveLength(1);
  });

  it("keeps a useful background summary when its waiting send stops", async () => {
    const h = setup({ messages: Array.from({ length: 70 }, (_, index) => turn(`t${index}`, `request ${index}`)).flat() });
    let finish!: (text: string) => void;
    h.generateText.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    h.build.onSettled("bot", THREAD);
    await quiet();
    expect(h.generateText).toHaveBeenCalledOnce();
    h.task.resumeSeed = undefined;
    h.bot.busy = true;
    let current = true;
    const waiting = deferred<void>();
    const settle = h.build.settle;
    vi.spyOn(h.build, "settle").mockImplementationOnce((...args) => {
      waiting.resolve();
      return settle(...args);
    });
    const stopped = h.send("next request", false, () => current);
    await waiting.promise;
    current = false;
    finish("SUMMARY\nthe harbor decisions");
    expect(await stopped).toMatchObject({ cancelled: true });
    h.bot.busy = false;
    expect(h.appended).toHaveLength(1);
    expect((await h.send()).prepared).toMatchObject({ status: "ready", compactionId: "summary-0" });
    expect(h.generateText).toHaveBeenCalledOnce();
  });

  it("keeps the running build when the real size clears a send that cannot resume", async () => {
    const window = { model: MODEL, tokens: 1_000_000 };
    const h = setup({ messages: fillers(1, 14), nativePrompt: { cursor: "s1", first: 11_254, last: 900_000, growth: 68_400, window } });
    let finish!: (text: string) => void;
    h.generateText.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    h.build.onSettled("bot", THREAD);
    await quiet();
    await vi.waitFor(() => expect(h.generateText).toHaveBeenCalledOnce());
    h.task.nativePrompt = { cursor: "s1", first: 11_254, last: 118_622, growth: -781_378, window };
    h.task.resumeSeed = undefined;
    const sending = h.send();
    await Promise.resolve();
    finish("SUMMARY\nthe harbor decisions");
    const { prepared } = await sending;
    expect(prepared).toMatchObject({ status: "ready", compactionId: "summary-0" });
    expect(prepared.compaction).toBeUndefined();
    expect(h.appended).toHaveLength(1);
  });

  it("summarizes first on a near session with no build under way", async () => {
    const h = nearPoint();
    const { prepared, summarySkipped } = await h.send();
    expect(summarySkipped).toBe(false);
    expect(h.generateText).toHaveBeenCalled();
    expect(prepared.compaction).toMatchObject({ coveredThroughId: "plant-b" });
    expect(h.appended).toHaveLength(1);
  });

  it("counts a landed build as the cycle's one summary, through Claude's boundary", async () => {
    const h = nearPoint();
    h.build.onSettled("bot", THREAD);
    await quiet();
    await h.build.idle();
    expect(h.appended).toHaveLength(1);
    h.generateText.mockClear();
    expect((await h.send()).prepared.compaction).toBeUndefined();
    h.task.nativePrompt = { ...h.task.nativePrompt!, last: 12_000, growth: -46_114 };
    expect((await h.send()).prepared.compaction).toBeUndefined();
    expect(h.generateText).not.toHaveBeenCalled();
    expect(h.appended).toHaveLength(1);
  });

  it("counts an inline summary as the cycle's one summary", async () => {
    const h = nearPoint();
    await h.send();
    expect(h.appended).toHaveLength(1);
    h.rows.push(message("reply", "noted", { role: "bot" }));
    h.generateText.mockClear();
    h.build.onSettled("bot", THREAD);
    await quiet();
    await h.build.idle();
    expect((await h.send()).prepared.compaction).toBeUndefined();
    expect(h.generateText).not.toHaveBeenCalled();
    expect(h.appended).toHaveLength(1);
  });

  it("still builds over the turn cap", async () => {
    const h = setup({
      messages: Array.from({ length: 70 }, (_, index) => turn(`t${index}`, `request ${index}`)).flat(),
      nativePrompt: { cursor: "s1", first: 11_254, last: 118_622, growth: 68_400, window: { model: MODEL, tokens: 1_000_000 } },
    });
    const { prepared, summarySkipped } = await h.send();
    expect(summarySkipped).toBe(false);
    expect(prepared.compaction).toBeDefined();
  });

  describe.each<[string, (h: Harness) => void]>([
    ["the session moved on", (h) => { h.task.resumeCursors.claude = "s2"; h.task.resumeSeed = { instanceId: "claude", cursor: "s2", compactionId: null }; }],
    ["no size was reported", (h) => { h.task.nativePrompt = undefined; }],
    ["there is no session", (h) => { h.task.resumeCursors = {}; h.task.resumeSeed = undefined; }],
    ["the branch was rewound", (h) => { h.bot.rewound = true; }],
    ["the session was never seeded", (h) => { h.task.resumeSeed = undefined; }],
    ["the model changed", (h) => { h.task.lastModel = "claude-sonnet-5-6"; }],
  ])("when %s", (_name, change) => {
    const window = { model: MODEL, tokens: 1_000_000 };

    it("summarizes an estimate over budget, however small the real size", async () => {
      const h = setup({ messages: fillers(1, 14), nativePrompt: { cursor: "s1", first: 11_254, last: 118_622, growth: 68_400, window } });
      change(h);
      const { prepared, summarySkipped } = await h.send();
      expect(summarySkipped).toBe(false);
      expect(prepared.status).toBe("ready");
      expect(prepared.compaction.summary).toContain("the harbor decisions");
      expect(compaction.estimateContextTokens(prepared.transcript)).toBeLessThanOrEqual(870_300);
    });

    it("leaves an estimate under budget alone, however near the real size", async () => {
      const h = setup({ messages: turn("small", "hello"), nativePrompt: { cursor: "s1", first: 11_254, last: 900_000, growth: 68_400, window } });
      change(h);
      const { prepared } = await h.send();
      expect(prepared).toMatchObject({ status: "ready", compacted: false });
      expect(prepared.compaction).toBeUndefined();
      expect(h.generateText).not.toHaveBeenCalled();
    });
  });

  describe.each([
    ["codex", "gpt-5.5"],
    ["claudeAgent", "claude-sonnet-5-6"],
  ])("with no native point on %s %s", (driverKind, model) => {
    const window = { model, tokens: 200_000 };
    const engine = { driverKind, model, catalog: 200_000 };

    it("summarizes an estimate over budget", async () => {
      const h = setup({ ...engine, messages: Array.from({ length: 12 }, (_, index) => turn(`t${index}`, harbor(20_000))).flat(), nativePrompt: { cursor: "s1", first: 1_000, last: 2_000, growth: 1_000, window } });
      const { prepared, summarySkipped } = await h.send();
      expect(summarySkipped).toBe(false);
      expect(prepared.compaction).toBeDefined();
      if (driverKind === "codex") {
        expect(h.generateText).not.toHaveBeenCalled();
        expect(compaction.isFallbackSummary(prepared.compaction.summary)).toBe(true);
      } else expect(h.generateText).toHaveBeenCalled();
    });

    it("leaves an estimate under budget alone", async () => {
      const h = setup({ ...engine, messages: turn("small", "hello"), nativePrompt: { cursor: "s1", first: 1_000, last: 190_000, growth: 1_000, window } });
      const { prepared, summarySkipped } = await h.send();
      expect(summarySkipped).toBe(false);
      expect(prepared).toMatchObject({ status: "ready", compacted: false });
      expect(h.generateText).not.toHaveBeenCalled();
    });
  });
});
