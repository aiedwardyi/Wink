import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as compaction from "./context-compaction.ts";
import { decodeCodexSelection, OFFICIAL_CODEX_PROVIDER } from "./drivers/codex-catalog.ts";
import { PaneDeliveries, planPaneDelivery } from "./pane-delivery.ts";
import { composeUserTurnPrompt } from "./replies.ts";
import { continueQueuedDrainIfIdle } from "./steer-queue.ts";
import { Store, type Message } from "./store.ts";
import { createSummaryBuild, inlineDeadlineMs, inlineSummarizer, type SummaryBuild } from "./summary-build.ts";
import { summaryInstance } from "./summary-instance.ts";
import { asksNudge, isStatusTurn } from "./task-asks.ts";
import * as turnContext from "./turn-context.ts";
import type { NativePrompt, ResumeSeed } from "./turn-context.ts";
import type { ContextCompactionV1 } from "../shared/context-compaction.ts";

// Execute the production send path without booting the server.
const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const start = source.indexOf("  const modelContextWindow =");
const body = source.slice(start, source.indexOf("  ensureChatLatency({ sendId: latencySendId", start));
const lateStart = source.indexOf("const waitedMs = await summaryBuild.settle(", source.indexOf("const replayOverflow ="));
const lateWait = source.slice(lateStart, source.indexOf(";", lateStart) + 1);
const javascript = ts.transpileModule(`async function run(scope) { with (scope) {
  ${body}
  const overflow = async (requestText) => {
    const replayOverflow = true;
    const finalGraceInputs = { ...graceInputs, grace: { ...summaryGrace, requestText } };
    ${lateWait}
    return prepareContext(store.activePath(threadId), waitedMs);
  };
  return { prepared, summarySkipped, summaryWaitMs, prepareContext, codexHistory, requestTokens, replayRoom, overflow };
} }`, {
  compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None },
}).outputText;
const runSend = new Function(`${javascript}\nreturn run;`)() as (scope: object) => Promise<any>;
const buildStart = source.indexOf("const summaryBuild = createSummaryBuild(");
const runBuild = new Function("scope", `with (scope) { ${source.slice(buildStart, source.indexOf("\n});", buildStart) + 4)} return summaryBuild; }`);

const MODEL = "claude-opus-5-5";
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
  const appended: Message[] = [];
  const generateText = vi.fn(async (_prompt: string): Promise<string> => "SUMMARY\nthe harbor decisions");
  const store = {
    holdPaneNotes: vi.fn(),
    markPaneNotesDelivered: vi.fn(),
    taskByThread: () => task as never,
    activePath: () => [...rows],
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
      const saved: Message = { id: `summary-${appended.length}`, at: 1_000, role: "bot", kind: "compaction", compaction: value };
      rows.push(saved);
      appended.push(saved);
      return saved;
    },
  };
  const instanceId = driverKind === "codex" ? "codex" : "claude";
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
  const build: SummaryBuild = runBuild({
    ...compaction, ...turnContext, createSummaryBuild, summaryInstance, planPaneDelivery, summaryRepair: undefined,
    store: { ...store, bot: () => bot }, registry: { get: () => instance }, resolvedBotSelection: () => ({ instanceId, model }),
    cfg: {}, accounts: { snapshot: [] }, process: { env: {} }, instanceConfigs: () => ({ [instanceId]: { environment: env } }),
    botHasActiveTurn: () => bot.busy, taskPacketForWrite: () => ({}), taskRecordBlock: () => "Goal: hold the line",
  });
  builds.push(build);
  const paneDeliveries = new PaneDeliveries(store);
  const send = async (text = "next request", recovering = false) => {
    const userMessage = store.appendMessage(THREAD, { role: "user", kind: "text", text });
    const skipTranscript = new Set([userMessage.id]);
    const result = await runSend({
      ...compaction, ...turnContext, composeUserTurnPrompt, inlineDeadlineMs, inlineSummarizer, summaryInstance, asksNudge, isStatusTurn, goalsOf: () => [],
      codexModel: driverKind === "codex" ? decodeCodexSelection(model) : undefined, OFFICIAL_CODEX_PROVIDER, heldQuestions: new Map(),
      store, paneDeliveries, planPaneDelivery, task, instance, model, instanceId, threadId: THREAD, bot, summaryBuild: build,
      cfg: {}, accounts: { snapshot: [] }, process: { env: {} }, instanceConfigs: () => ({ [instanceId]: { environment: env } }),
      text, userMessage, skipTranscript, opts: {}, holdNotes: undefined, routineTurn: false, recovering, priorTaskPacket: undefined, commsDepth: 0,
      latencySendId: "send", memoryLookup: { ready: () => undefined }, taskPacketForWrite: () => undefined, closeMergedAsks: () => ({ ids: [], shown: (record: unknown) => record, notes: () => [] }), persistTaskPacket: () => undefined, stampTaskResumePacket: () => undefined,
      unsettledRequest: () => "", lastUserInstruction: () => undefined, taskRows: (rows: Message[]) => rows, decodeInjectId: () => null, logSummaryCall: () => {}, startedTurn: () => ({}),
    });
    return { ...result, skipTranscript };
  };
  return { rows, appended, generateText, store, task, bot, build, send };
}
type Harness = ReturnType<typeof setup>;

function codexReplay(first: number, last: number, growth: number) {
  const model = "gpt-6.3-astra";
  const catalog = 258_400;
  const h = setup({
    driverKind: "codex", model, catalog,
    nativePrompt: { cursor: "s1", first, last, growth, window: { model, tokens: catalog } },
    messages: [
      message("covered", "keep the harbor plan"),
      message("saved", "", { role: "bot", kind: "compaction", compaction: {
        v: 1, summary: "The harbor plan is approved.", coveredThroughId: "covered", firstKeptId: null,
        contextWindow: catalog, estimatedTokensBefore: 30, sourceMessageCount: 1,
      } }),
      ...Array.from({ length: 70 }, (_, i) => turn(`t${i}`, "keep going")).flat(),
    ],
  });
  h.task.resumeSeed = { instanceId: "codex", cursor: "s1", compactionId: "saved", nativeReplay: true };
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
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("native send path", () => {
  it("holds replay checks without retaining the covered text or previous summary", async () => {
    const h = codexReplay(150_000, 190_000, 2_000);
    h.rows[0]!.text = "covered harbor record ".repeat(5_000);
    const writes = vi.spyOn(Map.prototype, "set");
    h.build.onSettled("bot", THREAD);
    await h.build.idle();
    const held = writes.mock.calls.find(([key, value]) => key === THREAD && value?.holdForReplay)?.[1];
    writes.mockRestore();
    expect(held).toBeDefined();
    expect(held.prefix.length).toBeLessThanOrEqual(64);
    expect(held.previousValue.length).toBeLessThanOrEqual(64);
    expect(JSON.stringify(held)).not.toMatch(/covered harbor record|The harbor plan is approved/);
  });

  it.each([
    ["room Stop", "  if (!lane && store.bot(botId)?.busy)", "\n}"],
    ["chat dispatch failure", '      store.setActivity(bot.id, "idle");\n      clearSendRunning(bot.id);\n      opts?.onDispatchError', "\n    } finally {"],
    ["room dispatch failure", "  if (store.group(group.id)?.busyBotId === bot.id) {\n    groupSpeakers.delete(threadId);", "\n  // chained mentions"],
    ["chat preparation fails", "    turnStartClaims.delete(botId);", "\n  }\n}"],
    ["a stopped room releases the driver", "    releaseTurnStart();\n    if (lane)", "\n  }\n}"],
  ])("resumes a repaired chat after %s", async (_reason, first, last) => {
    const h = codexReplay(150_000, 190_000, 2_000);
    h.bot.busy = true;
    h.build.repairResolved(h.bot.id, THREAD);
    expect(h.build.inflight(THREAD)).toBe(false);
    const start = source.indexOf(first);
    expect(start).toBeGreaterThan(0);
    const release = new Function("scope", `with (scope) { ${source.slice(start, source.indexOf(last, start))} }`);
    const noop = () => {};
    const idle = () => { h.bot.busy = false; };
    release({
      summaryBuild: h.build, bot: h.bot, botId: h.bot.id, threadId: "other", group: { id: "room" }, groupSpeakers: new Map(),
      store: { bot: () => h.bot, group: () => ({ busyBotId: h.bot.id }), messagesFor: () => [], patchGroup: noop, setActivity: idle },
      turnStartClaims: { delete: idle }, releaseTurnStart: idle, botHasActiveTurn: () => h.bot.busy, continueQueuedDrainIfIdle,
      lane: false, outcome: "dispatch_failed", keepRoomTurnInstruction: true, messagesAtStart: 0, turnAddedMessage: () => false,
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

  it.each([true, false])("uses the build when a late send overflows Codex replay after saving typed values (finished: %s)", async (finished) => {
    const h = codexReplay(110_000, 142_000, 50_000);
    h.rows[2] = message("t0-u", "Send it to crew@example.test");
    let finish!: (text: string) => void;
    if (!finished) h.generateText.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    h.build.onSettled("bot", THREAD);
    if (finished) await h.build.idle();
    const { prepared, codexHistory, replayRoom, overflow, summarySkipped } = await h.send();
    expect(codexHistory).toBe(true);
    expect(summarySkipped).toBe(false);
    expect(prepared.replaySummary.compaction.summary).toContain("crew@example.test");
    const requestText = "x".repeat(9_000);
    expect(compaction.estimateContextTokens([{ text: requestText }])).toBeGreaterThan(replayRoom);
    const sending = overflow(requestText);
    if (!finished) finish("SUMMARY\nthe harbor decisions");
    const compacted = await sending;
    expect(compacted.compaction).toBeUndefined();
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
    expect(createHash("sha256").update(JSON.stringify(output)).digest("hex")).toMatchInlineSnapshot(`"a8f021bb10dfcd158e80ba8a49840dd851d1d4317f8ea2efd120511a50fb1efa"`);
  });

  it.each([false, true])("shares a projection per send revision (mid-send edit: %s)", async (edit) => {
    const h = setup({ messages: [] });
    const store = new Store(() => ({ instanceId: "claude", model: MODEL }));
    const threadId = edit ? "mid-send-edit" : "steady-send";
    const previous = store.appendMessage(threadId, { role: "bot", kind: "text", text: "previous reply" });
    vi.spyOn(h.store, "appendMessage").mockImplementation((_id, row) => store.appendMessage(threadId, row));
    vi.spyOn(h.store, "messagesFor").mockImplementation(() => store.messagesFor(threadId));
    const paths = vi.spyOn(h.store, "activePath").mockImplementation(() => store.activePath(threadId));
    let settle!: (waitedMs: number) => void;
    vi.spyOn(h.build, "settle").mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));

    const sending = h.send();
    if (edit) store.patchMessage(threadId, previous.id, { text: "updated reply" });
    settle(0);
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
    ["the model changed", (h) => { h.task.lastModel = "claude-sonnet-5-5"; }],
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
    ["claudeAgent", "claude-sonnet-5-5"],
  ])("with no native point on %s %s", (driverKind, model) => {
    const window = { model, tokens: 200_000 };
    const engine = { driverKind, model, catalog: 200_000 };

    it("summarizes an estimate over budget", async () => {
      const h = setup({ ...engine, messages: Array.from({ length: 12 }, (_, index) => turn(`t${index}`, harbor(20_000))).flat(), nativePrompt: { cursor: "s1", first: 1_000, last: 2_000, growth: 1_000, window } });
      const { prepared, summarySkipped } = await h.send();
      expect(summarySkipped).toBe(false);
      expect(prepared.compaction).toBeDefined();
      expect(h.generateText).toHaveBeenCalled();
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
