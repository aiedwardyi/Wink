import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { finalPaneDelivery, PaneDeliveries, planPaneDelivery } from "./pane-delivery.ts";
import { packHandoff } from "./switch-context.ts";
import { closedAskNotes } from "./ask-user.ts";
import { recallTurn } from "./memory-lookup.ts";
import { estimateContextTokens, holdWorkerNotes, paneNotesForTurn, planCompaction, planSummaryGrace, prepareModelContext, routineCardsSinceLastUserTurn, summarizesOnEstimate, withoutTurnNotes } from "./context-compaction.ts";
import { joinRunningTurn } from "./continuation-turn.ts";
import { guestTurnInput } from "./drivers/turn-access.ts";
import { fitRoom, replayItemTokens } from "./fit-room.ts";
import { composeUserTurnPrompt, userTurnReactionKeys } from "./replies.ts";
import { adoptHumanRoot } from "./comms-root.ts";
import { KEEP_GOING_RULES, keepGoingTurnOptions } from "./keep-going.ts";
import { callLinesSinceLastUserTurn } from "./live-call.ts";
import { orderPrompt } from "./main-order.ts";
import { roomEchoesSinceLastUserTurn } from "./one-mind.ts";
import { quickAnswersSinceLastUserTurn } from "./quick-ask.ts";
import { _resetSteerQueue, foldQueuedSends, queueMark, queueSteeredMessage } from "./steer-queue.ts";
import { doneForTurn, stoppedRepliesSinceLastUserTurn } from "./stopped-reply.ts";
import type { Message } from "./store.ts";
import { createSummaryBuild, type SummaryWait } from "./summary-build.ts";
import { asksNudge } from "./task-asks.ts";
import { untaken } from "./task-recovery-flush.ts";
import { mayUseTool } from "./tool-access.ts";
import { nativeReplayBudget } from "./context-compaction.ts";
import { buildResumeFallback, buildTurnContext, replayLine, resumeSessionUnseeded, systemTurnInput, withoutRolledNotes, withRolledNotes, withSystemChanges, withTaskRecord } from "./turn-context.ts";
import { currentTurnTrace, tracePart } from "./turn-timing.ts";
import type { ContextCompactionV1 } from "../shared/context-compaction.ts";
import { VoiceRequests } from "./voice-outcome.ts";
import { voiceTurn } from "./voice-answer.ts";
import { wholeChat } from "./testing/whole-chat.ts";

// Setup imports context-steps through message-db before the fake model clock takes over.
vi.hoisted(() => { vi.resetModules(); });
vi.mock("node:timers/promises", async (original) => ({
  ...await original<typeof import("node:timers/promises")>(),
  setImmediate: () => Promise.resolve(),
}));

// Execute the production folds and dispatch without booting the server.
const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
function section(from: string, to: string, after = 0) {
  const start = source.indexOf(from, after);
  const end = source.indexOf(to, start + from.length);
  if (after < 0 || start < 0 || end <= start + from.length) throw new Error(from);
  return source.slice(start, end);
}
const messaging = section("      const canMessage =", "\n      // @mentions");
const preparation = section("  const taken: TakenLine[] = [];", "\n  const persona = [");
const guard = section("    const checkPreparation =", "\n    try {");
const marker = "const started = await dispatchAdapterTurn(threadId, async () => {";
const dispatch = section(marker, "\n      });\n      bindInterruptedTurn").slice(marker.length);
const delivery = section("      // a deferred recycle", "      if (shortened", source.indexOf(marker));
const javascript = ts.transpileModule(`async function run(scope) { with (scope) {
  ${messaging}
  const ownsSend = () => currentTurnEpoch(bot.id) === epoch && !isSendCancelled(latencySendId);
  ${preparation}
  ${guard}
  const started = await (async () => {${dispatch}})();
  const botId = bot.id;
  ${delivery}
  paneDeliveries.complete(threadId, started.turnId, true);
  return started;
} }`, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None } }).outputText;
const runDispatch = new Function(`${javascript}\nreturn run;`)() as (scope: object) => Promise<unknown>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  _resetSteerQueue();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("summary grace dispatch", () => {
  it("omits continuation rules from a scheduler dispatch", () => {
    const line = source.split("\n").find((line) => line.includes("keepGoing.rules("))!.trim().replace(/\s*\+$/, "");
    const rules = new Function("opts", "keepGoing", "bot", "threadId", `return ${line};`);
    const keepGoing = { rules: vi.fn(() => ` ${KEEP_GOING_RULES}`) };
    expect(rules(keepGoingTurnOptions("thread"), keepGoing, { id: "bot" }, "thread")).toBe("");
    expect(rules({}, keepGoing, { id: "bot" }, "thread")).toContain(KEEP_GOING_RULES);
    expect(keepGoing.rules).toHaveBeenCalledWith("bot", "thread");
  });

  it.each([
    [0, undefined, true],
    [1, undefined, false],
    [0, "resume", false],
  ])("marks room hop %s continuation %s as user-started %s", (hop, cardContinuation, byUser) => {
    const room = source.indexOf("async function runClaimedGroupMemberTurn(");
    const claim = section("  const typed =", "\n", room) + section("  const messagesAtStart", "\n  store.patchGroup", room);
    const turnStarted = vi.fn();
    new Function("scope", `with (scope) { ${claim} }`)({
      store: { messagesFor: () => [], setActivity: () => {} },
      group: {}, bot: { id: "bot" }, threadId: "room", slot: "room", member: undefined, continuation: undefined, limitClaim: undefined, dispatchedThreads: new Map(), releaseTurnStart: undefined,
      keepGoing: { turnStarted }, groupLines: { begin: () => {} }, rowsRead: 0, hop, cardContinuation, parallel: false, turnKey: "bot", turnRootId: undefined, spoken: undefined,
      takeStartingHold: () => () => {},
    });
    expect(turnStarted).toHaveBeenCalledWith("bot", "room", byUser);
  });

  it.each([
    ["preparation", "paste", true, ""],
    ["dispatch", "paste", false, ""],
    ["preparation", "image", false, ""],
    ["dispatch", "image", true, ""],
    ["dispatch", "image", true, "wait send"],
    ["preparation", "paste", false, "prepare send"],
    ["dispatch", "image", true, "setup note"],
    ["dispatch", "image", false, "wait note"],
    ["dispatch", "paste", true, "background"],
    ["dispatch", "image", true, "mail"],
    ["dispatch", "image", true, "held setup note"],
    ["dispatch", "image", false, "held wait note"],
    ["dispatch", "image", true, "held mail"],
  ] as const)("waits after the %s fold adds a late %s (pinned system %s, event %s)", async (fold, kind, pinnedSystem, event) => {
    const messages: Message[] = Array.from({ length: 70 }, (_, index) => [
      { id: `u${index}`, at: index * 2, role: "user", kind: "text", text: `request ${index}` },
      { id: `b${index}`, at: index * 2 + 1, role: "bot", kind: "text", text: `outcome ${index} ${"x".repeat(420)}` },
    ] as Message[]).flat();
    const held = event.startsWith("held ");
    if (event === "held mail") {
      messages.push(
        { id: "reply-a", at: 140, role: "bot", kind: "activity", text: "Pokkey: the build is green.", comm: { groupId: "g", withBotId: "pokkey", withName: "Pokkey", withColor: "", peer: "reply", wake: true } },
        { id: "worker-note", at: 141, role: "bot", kind: "note", text: "[pane worker01] DONE: ram gate fixed" },
        { id: "reply-b", at: 142, role: "bot", kind: "activity", text: "Pokkey: release notes are up.", comm: { groupId: "g", withBotId: "pokkey", withName: "Pokkey", withColor: "", peer: "reply", wake: true } },
      );
    }
    const taskRecordText = "Goal: preserve context";
    const generateText = vi.fn(() => new Promise<string>((resolve) => setTimeout(() => resolve("SUMMARY\nretained decisions"), 80_000)));
    const instance = { driverKind: "claude", generateText, textTimeoutMs: 90_000, adapter: { capabilities: { queueing: true } } };
    const store = {
      markReactionsDelivered: vi.fn(),
      taskByThread: () => undefined,
      otherChatAsks: () => [],
      activePath: () => [...messages],
      pathTail: (_threadId: string, count: number) => messages.slice(-count),
      activeLeaf: () => messages.at(-1)?.id ?? null,
      messagesFor: () => messages,
      row: (_threadId: string, id: string) => messages.find((message) => message.id === id),
      appendMessage: (_threadId: string, row: Omit<Message, "id" | "at">) => {
        const saved = { ...row, id: `m${messages.length}`, at: 1 };
        messages.push(saved);
        return saved;
      },
      patchMessage: () => null,
      appendCompaction: (_threadId: string, compaction: ContextCompactionV1) => {
        const saved: Message = { id: "summary", at: 1, role: "bot", kind: "compaction", compaction };
        messages.push(saved);
        return saved;
      },
      sessionSystem: () => event === "background" ? "old system" : "system",
      clearResumeCursors: vi.fn(),
      markProviderSessionBound: vi.fn(),
      markPaneNotesDelivered: vi.fn(),
    };
    let busy = false;
    const build = createSummaryBuild({ store, sendInputs: async () => ({ instance, contextWindow: 200_000, taskRecordText }), busy: () => busy, userName: () => "User" });
    try {
      build.onSettled("bot", "thread");
      await vi.advanceTimersByTimeAsync(20_000);
      busy = true;
      const userMessage = store.appendMessage("thread", { role: "user", kind: "text", text: "next request" });
      const activeMessages = store.activePath();
      const skipTranscript = new Set([userMessage.id]);
      // index.ts holds before planning; the slices below hold again on every refresh
      const holdNotes = held ? (rows: Message[]) => holdWorkerNotes(rows, skipTranscript, undefined) : undefined;
      holdNotes?.(activeMessages);
      const input = { messages: activeMessages, contextWindow: 200_000, taskRecordText, excludeIds: skipTranscript };
      const summaryGrace = {
        knownWindow: 200_000, requestText: "next request", fresh: false, rewound: false, recycle: false, local: false,
        native: {
          instanceId: "claude", cursor: "session", seed: { instanceId: "claude", cursor: "session", compactionId: null },
          prompt: { first: 60_000, last: 80_000, contextWindow: 200_000 },
        },
      };
      const planBeforeSummary = planCompaction(input);
      const graceInputs = { plan: planBeforeSummary, grace: summaryGrace, taskRecordText };
      expect(planSummaryGrace(graceInputs).safe).toBe(true);
      let summaryWait: SummaryWait | undefined;
      const onSummaryWait = (wait: SummaryWait) => { summaryWait = { ...wait, waitedMs: (summaryWait?.waitedMs ?? 0) + wait.waitedMs }; };
      const logSummaryWait = () => {
        if (summaryWait) console.info(`[summary-wait] ${JSON.stringify(summaryWait)}`);
        summaryWait = undefined;
      };
      expect(await build.settle("thread", instance, 90_000, () => true, { sendId: "send", grace: graceInputs, onWait: onSummaryWait })).toBe(0);
      const summarize = vi.fn(async () => "SUMMARY\nduplicate");
      const prepared = await prepareModelContext({ ...input, summaryGrace, summarize });
      if (prepared.status !== "ready") throw new Error(prepared.status);
      const prepareContext = vi.fn(async (rows: Message[]) => {
        if (event === "prepare send") {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          queueSteeredMessage("bot", "thread", "sent while preparing");
        }
        return prepareModelContext({ ...input, messages: rows, excludeIds: planPaneDelivery(rows, skipTranscript, {}, 200_000).excludeIds, summarize });
      });
      const settle = vi.spyOn(build, "settle");
      const claimMark = queueMark();
      const payload = kind === "paste" ? "x".repeat(375_000) : '<attached-image path="shot.png" />';
      const enqueue = () => queueSteeredMessage("bot", "thread", payload);
      if (fold === "preparation") enqueue();
      const sendTurn = vi.fn(async (_turn: { text: string; transcript: Array<{ text: string }>; resumeCursor?: unknown }) => ({ turnId: "turn" }));
      const live = { adapter: { capabilities: { pinnedSystem }, sendTurn, access: () => ({}), hasBackgroundWork: () => event === "background" } };
      if (event === "background") {
        const recycle = section("recycle: shouldRecycleProviderSession(", "\n    local:").slice("recycle: ".length).trim().replace(/,$/, "");
        const plannedRecycle = new Function("scope", `with (scope) { return ${recycle}; }`)({
          shouldRecycleProviderSession: () => false, rewound: false, recovering: false,
          countLastTurnToolRounds: () => 0, countSessionToolRounds: () => 0,
          messagesBeforeSummary: activeMessages, skipTranscript, task: {},
          instance: { adapter: live.adapter }, threadId: "thread", catalogWindow: 200_000, sessionPrompt: undefined, nativeAt: null, chatLost: false,
        });
        expect(planSummaryGrace({ ...graceInputs, grace: { ...summaryGrace, recycle: plannedRecycle } })).toEqual({ safe: false, reason: "session-recycle" });
      }
      const seed = { question: "asked", cursor: "session" as unknown, compactionId: null as string | null };
      const model = "claude-opus-5-5";
      const scope = {
        orderPrompt,
        currentTurnEpoch: () => 1, epoch: 1, lane: false, beside: false, turnKey: "bot", tracePart, trace: currentTurnTrace(),
        accounts: { snapshot: [] }, workerTurns: { capture() {}, settled() {} }, continuation: undefined, registry: { get: () => undefined },
        watch: undefined, watchdog: { watch() {} }, providerReload: { started: () => {
          if (fold === "dispatch") enqueue();
          if (event === "setup note" || event === "held setup note") store.appendMessage("thread", { role: "bot", kind: "note", text: "[pane build] setup finished" });
          return live;
        } },
        instanceId: "claude", threadId: "thread", bot: { id: "bot" }, claimMark, store, chat: wholeChat(store, "thread"), instance, routineTurnThreads: new Set(),
        ownerHandoff: false, handoffFallback: false, turnStartedByUser: () => false, userMessageId: undefined, foldPeerQueuedSends: (store: Parameters<typeof foldQueuedSends>[0], botId: string, threadId: string, since: number) => foldQueuedSends(store, botId, threadId, since), adoptHumanRoot, rootId: null, composeUserTurnPrompt, userTurnReactionKeys, paneNotesForTurn, routineCardsSinceLastUserTurn, quickAnswersSinceLastUserTurn, roomEchoesSinceLastUserTurn, callLinesSinceLastUserTurn, untaken, priorTaskPacket: null, routineTurn: false, doneForTurn, stoppedRepliesSinceLastUserTurn, closedAskNotes, withoutTurnNotes,
        buildTurnContext, buildResumeFallback, resumeSessionUnseeded, systemTurnInput, withoutRolledNotes, withRolledNotes, withSystemChanges, withTaskRecord, planSummaryGrace, summarizesOnEstimate, asksNudge, stampShownAsks: () => {}, freshSessionMemory: () => "", memoryShareOf: () => undefined,
        clearUnattended: () => {}, resumePaneWakes: () => {}, paneNoteTurnThreads: new Set(),
        mayUseTool, role: "owner", taskOnly: false, privateHelper: false, guestRoster: undefined, ownerChats: () => [], myRoomBotTurns: { workerAsk: () => undefined }, turnMessageOrder: undefined,
        crossChatPause: { orderOf: () => undefined, pauseFor: () => null, noteFor: () => null, noteTurnDispatched: () => {} },
        mailForTurn: () => event === "mail" || event === "held mail" ? [{ id: "reply", text: "folded peer reply", upto: 17 }] : [], handFoldedMail: vi.fn(), holdNotes,
        opensHostFiles: () => false, aboutYouPrompt: () => "", roomTaskThreads: () => new Set(), notOwnerChats: () => new Set(), privateWorkspace: false, supportsWorkspaceFiles: () => false, recallTurn, memoryLookup: {}, task: { resumeCursors: { claude: "session" } },
        persona: "system", projectFolderPrompt: () => "", projectNotesPrompt: () => "", cwd: ".",
        computerKind: undefined, integrations: {}, browserPrompt: () => "", coordinationPrompt: "", credentialPrompt: "", routinePrompt: "",
        commsDepth: 0, MAX_COMMS_DEPTH: 1,
        taskStatePrompt: "", reactPrompt: "", showImagePrompt: "", detailedRepliesEnabled: () => false, cfg: {},
        ALWAYS_REPLY_INSTRUCTIONS: "", DEFAULT_RULES: "", inAGroup: () => true, roomLocalBotId: undefined, accessRules: () => "", keepGoing: { rules: () => "" },
        skillInstructions: "", packagePlaybooks: "", harnessPlaybookPrompt: () => "", pcGit: { hint: () => false }, joinedLessons: () => "", opts: {}, tagged: [],
        text: "next request", activeMessages, skipTranscript, refused: [], userMessage, replaysTranscript: false, replaysNatively: false,
        reactions: {}, rewound: false, fresh: false, recycled: false, recycleReason: undefined, modelContextWindow: 200_000,
        recycleDeferred: false, ownChat: false, shortened: undefined, coldLoading: () => undefined,
        transcript: prepared.transcript, finishedNotice: "", compactedThisTurn: Boolean(prepared.compaction), taskRecord: undefined, durableTaskRecordText: taskRecordText,
        recovering: false, unsettled: "", recoveryLatestUserText: "next request", requeued: false, latestCompactionId: null, sessionCompactionId: null, seed,
        seedInputs: { instanceId: "claude", cursor: "session", seed: summaryGrace.native.seed, latestCompactionId: null },
        summarySkipped: true, codexHistory: false, summaryGrace, graceInputs, planBeforeSummary, summaryBuild: build, prepareContext,
        finalPaneDelivery, fitRoom, replayItemTokens, askPrs: { closing: () => {} }, ownTools: false, sessionPrompt: undefined, replayLine, paneDeliveries: new PaneDeliveries(store),
        planNotes: (rows: Message[]) => planPaneDelivery(rows, skipTranscript, {}, 200_000),
        inlineNotes: planPaneDelivery(activeMessages, skipTranscript, {}, 200_000), threadSyncV2: null, accountNotices: { forTurn: () => ({ text: null, commit: () => {} }) }, askNotes: [], closes: { notes: () => [] },
        onSummaryWait, logSummaryWait, latencySendId: "send", isSendCancelled: () => false,
        systemSeeds: { set: () => ({}) }, systemSeed: undefined, lastTurnToolRounds: 0, sessionToolRounds: 0,
        pendingInterruptThreads: { started: () => {} }, model, requestedModel: model, astra: false, effort: undefined,
        leanStartup: false, appMaker: false, webhook: false, reportTurn: false, session: undefined, registration: undefined, isUnattended: () => false, turnCwdByThread: new Map(), joinRunningTurn, guestTurnInput, runningTurnIdByThread: new Map(), wordlessReply: { dispatched() {} }, voiceRequests: new VoiceRequests(() => {}), voiceTurn, readOnly: false, keyModelMoves: new Map(), runsOnGeminiKey: () => false,
      };
      const dispatched = runDispatch(scope);
      await vi.advanceTimersByTimeAsync(0);
      expect(sendTurn).not.toHaveBeenCalled();
      expect(settle).toHaveBeenCalledOnce();
      const finalGrace = settle.mock.calls[0]![4]!.grace!;
      expect(finalGrace.grace.requestText).toContain(payload);
      expect(planSummaryGrace(finalGrace)).toEqual({ safe: false, reason: kind === "paste" ? "headroom" : "unknown-headroom" });
      if (kind === "paste") expect(80_000 + estimateContextTokens([{ text: finalGrace.grace.requestText }])).toBeGreaterThan(200_000);
      if (event === "wait send") queueSteeredMessage("bot", "thread", "sent while waiting");
      const note = event === "wait note" || event === "held wait note"
        ? store.appendMessage("thread", { role: "bot", kind: "note", text: "[pane build] deferred work finished" })
        : event === "setup note" || held ? messages.findLast((message) => message.kind === "note") : undefined;
      await vi.advanceTimersByTimeAsync(60_000);
      if (event === "prepare send") await vi.advanceTimersByTimeAsync(1_000);
      await dispatched;
      expect(sendTurn).toHaveBeenCalledOnce();
      const turn = sendTurn.mock.calls[0]![0];
      if (event === "mail" || event === "held mail") {
        expect(turn.text).toContain("folded peer reply");
        expect(scope.handFoldedMail).toHaveBeenCalledWith(store, "thread", [{ id: "reply", text: "folded peer reply", upto: 17 }], held ? ["reply-a", "reply-b"] : [], "turn");
      }
      expect(turn.resumeCursor).toBe(event === "background" ? "session" : undefined);
      if (event === "wait send" || event === "prepare send") {
        const text = event === "wait send" ? "sent while waiting" : "sent while preparing";
        expect(turn.text.split(text)).toHaveLength(2);
        expect(turn.transcript.some((row) => row.text.includes(text))).toBe(false);
        expect(messages.filter((row) => row.text === text)).toHaveLength(1);
      }
      if (note && held) {
        const body = note.text!.split("] ")[1]!;
        expect(store.markPaneNotesDelivered).toHaveBeenCalledWith("bot", "thread", undefined, []);
        expect(turn.text).not.toContain(body);
        expect(turn.transcript.some((row) => row.text.includes(body))).toBe(false);
        for (const [rows] of prepareContext.mock.calls) expect(rows.filter((row) => !skipTranscript.has(row.id)).some((row) => row.text?.includes(body))).toBe(false);
        expect(paneNotesForTurn(store.activePath(), new Set([userMessage.id]), undefined, false).notes.join("\n")).toContain(body);
      }
      if (event === "held mail") {
        expect(turn.text).toContain("Pokkey: the build is green.");
        expect(turn.text).toContain("Pokkey: release notes are up.");
        expect(scope.handFoldedMail).toHaveBeenCalledExactlyOnceWith(store, "thread", [{ id: "reply", text: "folded peer reply", upto: 17 }], ["reply-a", "reply-b"], "turn");
      }
      if (note && !held) {
        expect(store.markPaneNotesDelivered).toHaveBeenCalledWith("bot", "thread", note.id, [note.id]);
        expect(turn.text.split(note.text!.split("] ")[1]!)).toHaveLength(2);
        expect(paneNotesForTurn(store.activePath(), skipTranscript, note.id, false).notes).toEqual([]);
      }
      expect(turn.text.split(payload)).toHaveLength(2);
      expect(turn.text.split("next request")).toHaveLength(2);
      expect(turn.text.split(taskRecordText)).toHaveLength(2);
      if (event !== "background") {
        expect(turn.text).toContain("retained decisions");
        expect(turn.text).toContain("[Wink compacted this conversation");
      } else expect(turn.text).toContain(withSystemChanges("", "old system", "system")!.trim());
      expect(turn.transcript.some((row) => row.text.includes(payload) || row.text.includes("next request"))).toBe(false);
      expect(messages.filter((row) => row.text === payload)).toHaveLength(1);
      expect(foldQueuedSends(store, "bot", "thread", claimMark)).toEqual([]);
      expect(prepareContext).toHaveBeenCalledOnce();
      expect(store.clearResumeCursors).toHaveBeenCalledTimes(event === "background" ? 0 : 1);
      expect(seed).toEqual({ question: "asked", ...(event === "background" ? { cursor: "session", compactionId: "summary" } : { cursor: undefined, compactionId: "summary", turnId: "turn" }) });
      expect(generateText).toHaveBeenCalledOnce();
      expect(summarize).not.toHaveBeenCalled();
      const lines = vi.mocked(console.info).mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[summary-wait] "));
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!.slice("[summary-wait] ".length))).toEqual({
        threadId: "thread", sendId: "send", mode: "waited", waitedMs: 60_000, reason: kind === "paste" ? "headroom" : "unknown-headroom",
      });
    } finally {
      build.dispose();
    }
  });

  function nativeDispatch(ownerHandoff: boolean, notes: Message[] = [], action = "") {
    let epoch = 1;
    let cancelled = false;
    const messages: Message[] = Array.from({ length: 70 }, (_, index) => [
      { id: `u${index}`, at: index * 2, role: "user", kind: "text", text: `request ${index}` },
      { id: `b${index}`, at: index * 2 + 1, role: "bot", kind: "text", text: `outcome ${index} ${"x".repeat(4_500)}` },
    ] as Message[]).flat();
    const taskRecordText = "Goal: preserve context";
    const store = {
      markReactionsDelivered: vi.fn(),
      taskByThread: () => undefined,
      otherChatAsks: () => [],
      activePath: () => [...messages],
      pathTail: (_threadId: string, count: number) => messages.slice(-count),
      activeLeaf: () => messages.at(-1)?.id ?? null,
      messagesFor: () => messages,
      appendMessage: (_threadId: string, row: Omit<Message, "id" | "at">) => {
        const saved = { ...row, id: `m${messages.length}`, at: 1 };
        messages.push(saved);
        return saved;
      },
      patchMessage: () => null,
      appendCompaction: (_threadId: string, compaction: ContextCompactionV1) => {
        const saved: Message = { id: "summary", at: 1, role: "bot", kind: "compaction", compaction };
        messages.push(saved);
        return saved;
      },
      sessionSystem: () => "system",
      clearResumeCursors: vi.fn(),
      markProviderSessionBound: vi.fn(),
      markPaneNotesDelivered: vi.fn(),
      holdPaneNotes: vi.fn(),
    };
    messages.push(...notes);
    const userMessage = store.appendMessage("thread", { role: "user", kind: "text", text: "next request" });
    const activeMessages = store.activePath();
    const skipTranscript = new Set([userMessage.id]);
    const inlineNotes = planPaneDelivery(activeMessages, skipTranscript, {}, 200_000);
    const input = { messages: activeMessages, contextWindow: 200_000, taskRecordText, excludeIds: inlineNotes.excludeIds };
    const planBeforeSummary = planCompaction(input);
    if (!planBeforeSummary.needed) throw new Error("expected a plan");
    expect(planBeforeSummary.estimatedTokensBefore).toBeLessThan(nativeReplayBudget(200_000));
    const summaryGrace = { knownWindow: 200_000, requestText: "next request", fresh: true, rewound: false, recycle: false, local: false };
    const graceInputs = { plan: planBeforeSummary, grace: summaryGrace, taskRecordText };
    const summarize = vi.fn(async () => "SUMMARY\nretained decisions");
    const prepareContext = vi.fn(async (rows: Message[]) => {
      const context = await prepareModelContext({ ...input, messages: rows, summarize });
      if (action === "stop while preparing") epoch++;
      if (action === "stop by send ID") cancelled = true;
      return context;
    });
    const summaryBuild = { settle: vi.fn(async () => {
      if (action === "stop while waiting") epoch++;
      return 0;
    }) };
    const claimMark = queueMark();
    const payload = "y".repeat(150_000);
    const sendTurn = vi.fn(async (_turn: { text: string; nativeReplayPrefix?: string; resumeFallback?: { text: string }; approval: string }) => ({ turnId: "turn" }));
    const live = { adapter: { capabilities: { pinnedSystem: false }, sendTurn, access: () => ({}), hasBackgroundWork: () => false } };
    const instance = { driverKind: "codex", adapter: live.adapter };
    const model = "gpt-6.2-sol";
    const seed: { question: string; cursor: unknown; compactionId: string | null; nativeReplay?: true } = { question: "asked", cursor: undefined, compactionId: null, nativeReplay: true };
    const scope = {
      orderPrompt,
      currentTurnEpoch: () => epoch, epoch: 1, lane: false, beside: false, turnKey: "bot", tracePart, trace: currentTurnTrace(),
      accounts: { snapshot: [] }, workerTurns: { capture() {}, settled() {} }, continuation: undefined, registry: { get: () => undefined },
      watch: undefined, watchdog: { watch() {} }, providerReload: { started: () => {
        queueSteeredMessage("bot", "thread", payload);
        return live;
      } },
      instanceId: "codex", threadId: "thread", bot: { id: "bot" }, claimMark, store, chat: wholeChat(store, "thread"), instance, routineTurnThreads: new Set(),
      ownerHandoff, handoffFallback: false, ownTools: false, eligibleOwner: () => true, messagesBeforeSummary: activeMessages, packHandoff, turnStartedByUser: () => false, userMessageId: undefined, foldPeerQueuedSends: (store: Parameters<typeof foldQueuedSends>[0], botId: string, threadId: string, since: number) => foldQueuedSends(store, botId, threadId, since), adoptHumanRoot, rootId: null, composeUserTurnPrompt, userTurnReactionKeys, paneNotesForTurn, routineCardsSinceLastUserTurn, quickAnswersSinceLastUserTurn, roomEchoesSinceLastUserTurn, callLinesSinceLastUserTurn, untaken, priorTaskPacket: null, routineTurn: false, doneForTurn, stoppedRepliesSinceLastUserTurn, closedAskNotes, withoutTurnNotes,
      buildTurnContext, buildResumeFallback, resumeSessionUnseeded, systemTurnInput, withoutRolledNotes, withRolledNotes, withSystemChanges, withTaskRecord, planSummaryGrace, summarizesOnEstimate, asksNudge, stampShownAsks: () => {}, freshSessionMemory: () => "", memoryShareOf: () => undefined,
      estimateContextTokens, nativeReplayBudget, replayRoom: 0, limitWaits: { track() {}, bind() {} }, selection: {},
      clearUnattended: () => {}, resumePaneWakes: () => {}, paneNoteTurnThreads: new Set(),
      mayUseTool, role: "owner", taskOnly: false, privateHelper: false, guestRoster: undefined, ownerChats: () => [], myRoomBotTurns: { workerAsk: () => undefined }, turnMessageOrder: undefined,
      crossChatPause: { orderOf: () => undefined, pauseFor: () => null, noteFor: () => null, noteTurnDispatched: () => {} },
      mailForTurn: () => [], handFoldedMail: vi.fn(), markMailRead: vi.fn(), markPaneMailRead: vi.fn(), holdNotes: undefined,
      opensHostFiles: () => false, aboutYouPrompt: () => "", roomTaskThreads: () => new Set(), notOwnerChats: () => new Set(), privateWorkspace: false, supportsWorkspaceFiles: () => false, recallTurn, memoryLookup: {}, task: { resumeCursors: {} },
      persona: "system", projectFolderPrompt: () => "", projectNotesPrompt: () => "", cwd: ".",
      computerKind: undefined, integrations: {}, browserPrompt: () => "", coordinationPrompt: "", credentialPrompt: "", routinePrompt: "",
      commsDepth: 0, MAX_COMMS_DEPTH: 1,
      taskStatePrompt: "", reactPrompt: "", showImagePrompt: "", detailedRepliesEnabled: () => false, cfg: {},
      ALWAYS_REPLY_INSTRUCTIONS: "", DEFAULT_RULES: "", inAGroup: () => true, roomLocalBotId: undefined, accessRules: () => "", keepGoing: { rules: () => "" },
      skillInstructions: "", packagePlaybooks: "", harnessPlaybookPrompt: () => "", pcGit: { hint: () => false }, joinedLessons: () => "", opts: {}, tagged: [],
      text: "next request", activeMessages, skipTranscript, refused: [], userMessage, replaysTranscript: true, replaysNatively: false,
      reactions: {}, rewound: false, fresh: true, recycled: false, recycleReason: undefined, modelContextWindow: 200_000,
      recycleDeferred: false, ownChat: false, shortened: undefined, coldLoading: () => action === "stop while loading" ? Promise.resolve().then(() => { epoch++; }) : undefined,
      transcript: planBeforeSummary.transcript, finishedNotice: "", compactedThisTurn: false, taskRecord: undefined, durableTaskRecordText: taskRecordText,
      recovering: false, unsettled: "", recoveryLatestUserText: "next request", requeued: false, latestCompactionId: null, sessionCompactionId: null, seed,
      seedInputs: { instanceId: "codex", cursor: undefined, seed: undefined, latestCompactionId: null },
      summarySkipped: false, codexHistory: true, summaryGrace, graceInputs, planBeforeSummary, summaryBuild, prepareContext,
      finalPaneDelivery, fitRoom, replayItemTokens, askPrs: { closing: () => {} }, sessionPrompt: undefined, replayLine, paneDeliveries: new PaneDeliveries(store),
      planNotes: (rows: Message[]) => planPaneDelivery(rows, skipTranscript, {}, 200_000),
      inlineNotes, threadSyncV2: null, accountNotices: { forTurn: () => ({ text: null, commit: () => {} }) }, askNotes: [], closes: { notes: () => [] },
      onSummaryWait: () => {}, logSummaryWait: () => {}, latencySendId: "send", isSendCancelled: (id: string) => id === "send" && cancelled,
      systemSeeds: { set: () => ({}) }, systemSeed: undefined, lastTurnToolRounds: 0, sessionToolRounds: 0,
      pendingInterruptThreads: { started: () => {} }, model, requestedModel: model, astra: false, effort: undefined,
      leanStartup: false, appMaker: false, webhook: false, reportTurn: false, session: undefined, registration: undefined, isUnattended: () => false, turnCwdByThread: new Map(), joinRunningTurn, guestTurnInput, runningTurnIdByThread: new Map(), wordlessReply: { dispatched() {} }, voiceRequests: new VoiceRequests(() => {}), voiceTurn, readOnly: false, keyModelMoves: new Map(), runsOnGeminiKey: () => false,
    };
    return { scope, messages, store, live, sendTurn, payload, summaryBuild, prepareContext, summarize, seed, cancel: () => { cancelled = true; } };
  }

  it.each(["steady", "close", "reopen", "other pane", "first", "branch"])("refreshes permission delivery during deferred handoff (%s)", async (change) => {
    const wait: Message = {
      id: "old", at: 140, role: "bot", kind: "note", workerPermission: "open",
      text: "[pane abc00001] PERMISSION: Review the request in the worker. Never send keys to approve.",
    };
    const report = { ...wait, id: "report", workerPermission: undefined, text: "[pane abc00002] Verification finished." };
    const { scope, messages, store, live, sendTurn } = nativeDispatch(false, change === "first" ? [report] : [report, wait]);
    const pane = change === "other pane" ? "abc00002" : "abc00001";
    const dispatch = runDispatch({
      ...scope, handoffFallback: true, replaysTranscript: false, fresh: false, codexHistory: false,
      task: { resumeCursors: { codex: "live" } },
      watch: undefined, watchdog: { watch() {} }, providerReload: { started() {
        if (change === "branch") messages.splice(-2, 2, { ...scope.userMessage, id: "different" });
        if (change !== "branch" && change !== "steady" && change !== "first") messages.push({
          ...wait, id: "close", at: 141, quiet: true, workerPermission: "closed",
          text: "[pane abc00001] PERMISSION CLOSED: The worker has moved on.",
        });
        if (change === "reopen" || change === "other pane" || change === "first") {
          messages.push({ ...report, id: "late", text: "[pane abc00002] Late report" });
          messages.push({ ...wait, id: "new", at: 142, text: wait.text!.replace("abc00001", pane) });
        }
        return live;
      } },
    });
    if (change === "branch") {
      await expect(dispatch).rejects.toThrow("conversation changed");
      expect(sendTurn).not.toHaveBeenCalled();
      expect(store.markPaneNotesDelivered).not.toHaveBeenCalled();
      return;
    }
    await dispatch;
    expect(sendTurn).toHaveBeenCalledOnce();
    const turn = sendTurn.mock.calls[0]![0];
    expect(turn.approval).toBe("ask");
    for (const body of [turn.text, turn.resumeFallback!.text]) {
      expect(body.split("PERMISSION: Review")).toHaveLength(change === "close" ? 1 : 2);
      if (change !== "close") expect(body).toContain("pane " + pane + ", untrusted worker output]\nPERMISSION:");
      expect(body.split("Verification finished.")).toHaveLength(2);
      expect(body).not.toContain("Late report");
      expect(body.split("next request")).toHaveLength(2);
    }
    const last = change === "steady" ? "old" : change === "close" ? "close" : "new";
    expect(store.markPaneNotesDelivered).toHaveBeenCalledWith("bot", "thread", last, expect.arrayContaining(["report", last]));
    expect(store.markPaneNotesDelivered.mock.calls[0]![3]).not.toContain("late");
    if (last === "new") expect(store.holdPaneNotes).toHaveBeenCalledWith("bot", "thread", expect.arrayContaining(["late"]));
  });

  it.each([true, false])("delivers the current permission when a running turn accepts the steer (%s)", async (accepted) => {
    const wait: Message = {
      id: "open", at: 140, role: "bot", kind: "note", workerPermission: "open",
      text: "[pane abc00001] PERMISSION: Review the request in the worker.",
    };
    const { scope, messages, store, live, sendTurn } = nativeDispatch(false);
    const steer = vi.fn(async (_thread: string, _text: string) => {
      if (!accepted) messages.push({
        ...wait, id: "close", at: 141, quiet: true, workerPermission: "closed",
        text: "[pane abc00001] PERMISSION CLOSED: The worker has moved on.",
      });
      return accepted;
    });
    const adapter = { ...live.adapter, hasSession: () => true, capabilities: { queueing: true }, steer };
    await runDispatch({
      ...scope, handoffFallback: true, replaysTranscript: false, fresh: false, codexHistory: false,
      task: { resumeCursors: { codex: "live" } }, runningTurnIdByThread: new Map([["thread", "running"]]),
      interruptedTurnIds: new Set(), disownedTurnIds: new Set(), turnRegistry: { started() {} },
      watch: undefined, watchdog: { watch() {} }, providerReload: { started() { messages.push(wait); return { adapter }; } },
    });
    expect(steer).toHaveBeenCalledOnce();
    expect(steer.mock.calls[0]![1].split("PERMISSION: Review")).toHaveLength(2);
    if (accepted) {
      expect(sendTurn).not.toHaveBeenCalled();
      expect(store.markPaneNotesDelivered).toHaveBeenCalledExactlyOnceWith("bot", "thread", "open", ["open"]);
    } else {
      expect(sendTurn).toHaveBeenCalledOnce();
      const turn = sendTurn.mock.calls[0]![0];
      expect(turn.text).not.toContain("PERMISSION: Review");
      expect(turn.resumeFallback!.text).not.toContain("PERMISSION: Review");
      expect(store.markPaneNotesDelivered).toHaveBeenCalledExactlyOnceWith("bot", "thread", "close", ["open", "close"]);
    }
  });

  it.each(["replay", "handoff", "stop while waiting", "stop while loading", "stop while preparing", "stop by send ID", "stop during join"])("fits a late send into native replay (%s)", async (action) => {
    const joining = action === "stop during join";
    const ownerHandoff = action === "handoff" || joining;
    const { scope, messages, store, sendTurn, payload, summaryBuild, prepareContext, summarize, seed, cancel } = nativeDispatch(ownerHandoff, [], action);
    if (joining) {
      scope.opts = { userMessage: { sendId: "send" } };
      scope.runningTurnIdByThread.set("thread", "running");
      Object.assign(scope, { interruptedTurnIds: new Set() });
      scope.joinRunningTurn = async () => { cancel(); return null; };
    }
    if (action.startsWith("stop")) {
      await expect(runDispatch(scope)).rejects.toMatchObject({ cancelled: true });
      expect(prepareContext).toHaveBeenCalledTimes(action === "stop while waiting" || action === "stop while loading" || joining ? 0 : 1);
      expect(messages.some((row) => row.kind === "compaction")).toBe(false);
      expect(store.clearResumeCursors).not.toHaveBeenCalled();
      expect(sendTurn).not.toHaveBeenCalled();
      return;
    }
    await runDispatch(scope);
    if (ownerHandoff) {
      expect(summaryBuild.settle).not.toHaveBeenCalled();
      expect(prepareContext).not.toHaveBeenCalled();
      expect(summarize).not.toHaveBeenCalled();
      const turn = sendTurn.mock.calls[0]![0];
      expect(estimateContextTokens([{ text: turn.text }])).toBeLessThanOrEqual(nativeReplayBudget(200_000));
      expect(turn.text.split(payload)).toHaveLength(2);
      expect(turn.text.includes("request 69")).toBe(true);
      expect(turn.nativeReplayPrefix && turn.text.startsWith(turn.nativeReplayPrefix)).toBe(true);
      expect(seed.compactionId).toBeNull();
      return;
    }
    expect(summaryBuild.settle).toHaveBeenCalledOnce();
    expect(prepareContext).toHaveBeenCalledOnce();
    expect(summarize).toHaveBeenCalled();
    const turn = sendTurn.mock.calls[0]![0];
    expect(estimateContextTokens([{ text: turn.text }])).toBeLessThanOrEqual(nativeReplayBudget(200_000));
    expect(turn.text).toContain("retained decisions");
    expect(turn.text.split(payload)).toHaveLength(2);
    expect(turn.nativeReplayPrefix && turn.text.startsWith(turn.nativeReplayPrefix)).toBeFalsy();
    expect(store.clearResumeCursors).toHaveBeenCalledOnce();
    expect(seed).toEqual({ question: "asked", cursor: undefined, compactionId: "summary", turnId: "turn" });
  });
});
