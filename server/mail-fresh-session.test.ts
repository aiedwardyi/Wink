import { mkdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { closedAskNotes } from "./ask-user.ts";
import { recallTurn } from "./memory-lookup.ts";
import { DATA_DIR } from "./config.ts";
import * as context from "./context-compaction.ts";
import { joinRunningTurn } from "./continuation-turn.ts";
import { _resetPending, drainDelegations, finishDelegatedTurn, queueDelegation, type DelegatedTurn } from "./delegations.ts";
import { guestTurnInput } from "./drivers/turn-access.ts";
import { fitRoom, replayItemTokens } from "./fit-room.ts";
import * as mail from "./mail.ts";
import { callLinesSinceLastUserTurn } from "./live-call.ts";
import { orderPrompt } from "./main-order.ts";
import { closeMessageDb } from "./message-db.ts";
import { roomEchoesSinceLastUserTurn } from "./one-mind.ts";
import { finalPaneDelivery, PaneDeliveries, planPaneDelivery } from "./pane-delivery.ts";
import { GuestSessions } from "./rooms/guest-sessions.ts";
import { quickAnswersSinceLastUserTurn } from "./quick-ask.ts";
import { composeUserTurnPrompt, turnReplaysTranscript, userTurnReactionKeys } from "./replies.ts";
import { _resetSteerQueue, foldQueuedSends, queueMark } from "./steer-queue.ts";
import { doneForTurn, stoppedRepliesSinceLastUserTurn } from "./stopped-reply.ts";
import { Store } from "./store.ts";
import { asksNudge } from "./task-asks.ts";
import { untaken } from "./task-recovery-flush.ts";
import { mayUseTool } from "./tool-access.ts";
import * as turns from "./turn-context.ts";
import { currentTurnTrace, tracePart } from "./turn-timing.ts";
import { removeTestData } from "./testing/test-home.ts";
import { wholeChat } from "./testing/whole-chat.ts";
import { VoiceRequests } from "./voice-outcome.ts";
import { voiceTurn } from "./voice-answer.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
function section(from: string, to: string): string {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  if (start < 0 || end < start) throw new Error(`Missing dispatch section: ${from}`);
  return source.slice(start, end);
}

// Run the production recycle, folds, adapter dispatch and acknowledgements without booting the server.
const messaging = section("      const canMessage =", "\n      // @mentions");
const preparation = section("  const hasPriorUserTurn =", "\n  const persona = [");
const marker = "const started = await dispatchAdapterTurn(threadId, async () => {";
const dispatch = section(marker, "\n      });\n      bindInterruptedTurn").slice(marker.length);
const delivery = section("      // a deferred recycle's live session", "\n      if (shortened");
const javascript = ts.transpileModule(`async function run(scope) { with (scope) {
  const ownsSend = () => currentTurnEpoch(bot.id) === epoch && !isSendCancelled(opts?.sendId);
  ${messaging}
  ${preparation}
  ${section("    const checkPreparation =", "\n    try {")}
  const started = await (async () => { ${dispatch} })();
  const botId = bot.id;
  ${delivery}
  paneDeliveries.complete(threadId, started.turnId, true);
  return { started, recycled, resume };
} }`, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None } }).outputText;
const runDispatch = new Function(`${javascript}\nreturn run;`)();

beforeEach(async () => {
  closeMessageDb();
  removeTestData(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  _resetPending();
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  _resetPending();
  _resetSteerQueue();
  vi.restoreAllMocks();
});

it.each([[false, false], [true, false], [false, true]])("delivers a full reply once after session recycle (arrives mid-turn: %s, private helper: %s)", async (midTurn, helper) => {
  const instanceId = "claude";
  const model = "fake-model";
  const store = new Store(() => ({ instanceId, model }));
  const sender = store.createBot({}, { seedMessages: false });
  const peer = store.createBot({}, { seedMessages: false });
  const threadId = sender.threadId;
  store.appendMessage(threadId, { role: "user", kind: "text", text: "Delegate the verification" });
  store.markTaskDispatched(sender.id, threadId, instanceId, model);
  store.setResumeCursor(sender.id, instanceId, "old-provider-session", threadId);
  store.markResumeSeeded(sender.id, threadId, { instanceId, cursor: "old-provider-session", compactionId: null });
  const wakeSender = vi.fn();
  const bus = { store, broadcast: () => {}, wakeSender };
  const queued = queueDelegation(bus, sender, { toBotId: peer.id, message: "Verify every result", depth: 0 }, 1);
  expect(queued.result).toBe("ok");
  let delegated: DelegatedTurn | undefined;
  drainDelegations(bus, bus, threadId, (toBotId, _text, _depth, sourceThreadId, channel, taskId, sourceBotId) => {
    delegated = { toBotId, sourceThreadId, channelId: channel?.id, taskId, sourceBotId };
  });
  await vi.waitFor(() => expect(delegated?.taskId).toBe(queued.id));
  const reply = `BEGIN-REPLY\n${Array.from({ length: 520 }, (_, i) => `Result ${i}: verified the complete payload.`).join("\n")}\nEND-REPLY`;
  let turnNumber = 0;
  const sendTurn = vi.fn(async (_input: { text: string; transcript: Array<{ text: string }>; resumeCursor?: unknown }) => ({ turnId: `turn-${++turnNumber}` }));
  const instance = { driverKind: "fake", adapter: { capabilities: { sessionModelSwitch: "in-session" }, sendTurn, access: () => ({}) } };

  const send = async (text: string, privateHelper = false) => {
    const userMessage = store.appendMessage(threadId, { role: "user", kind: "text", text });
    const activeMessages = store.activePath(threadId);
    const skipTranscript = new Set([userMessage.id]);
    const inlineNotes = planPaneDelivery(activeMessages, skipTranscript, store.taskByThread(sender.id, threadId)!, 200_000);
    const prepared = await context.prepareModelContext({ messages: activeMessages, contextWindow: 200_000, taskRecordText: "", excludeIds: inlineNotes.excludeIds });
    if (prepared.status !== "ready") throw new Error(prepared.status);
    expect(prepared.compacted).toBe(false);
    const task = store.taskByThread(sender.id, threadId)!;
    const capture = vi.fn();
    const result = await runDispatch({
      ...context, ...turns, ...mail, quickAnswersSinceLastUserTurn, roomEchoesSinceLastUserTurn, callLinesSinceLastUserTurn, untaken, priorTaskPacket: null, routineTurn: false, doneForTurn, stoppedRepliesSinceLastUserTurn, closedAskNotes, orderPrompt, ownerHandoff: false, handoffFallback: false, turnStartedByUser: () => false, composeUserTurnPrompt, turnReplaysTranscript, userTurnReactionKeys, asksNudge, stampShownAsks: () => {}, freshSessionMemory: () => "", foldPeerQueuedSends: (store: Parameters<typeof foldQueuedSends>[0], botId: string, threadId: string, since: number) => foldQueuedSends(store, botId, threadId, since), tracePart, trace: currentTurnTrace(),
      inlineNotes, holdNotes: undefined, finalPaneDelivery, fitRoom, replayItemTokens, askPrs: { closing: () => {} }, ownTools: false, paneDeliveries: new PaneDeliveries(store),
      store, chat: wholeChat(store, threadId), bot: sender, threadId, task, instanceId, model, instance,
      requestedModel: model, astra: false, mayUseTool, role: privateHelper ? "member" : "owner", taskOnly: privateHelper, privateHelper, guestRoster: undefined,
      text, userMessage, activeMessages, skipTranscript, refused: [], transcript: prepared.transcript, prepared,
      finishedNotice: "", compactedThisTurn: false, latestCompactionId: null, sessionPrompt: undefined, nativeAt: null, ownChat: false, chatLost: false, shortened: undefined, memoryShareOf: () => undefined,
      currentTurnEpoch: () => 1, epoch: 1, lane: false, beside: false, waitClaim: undefined, turnKey: sender.id, claimMark: queueMark(), isSendCancelled: () => false,
      clearUnattended: () => {}, resumePaneWakes: () => {}, ownerChats: () => [], myRoomBotTurns: { workerAsk: () => undefined },
      crossChatPause: { orderOf: () => undefined, pauseFor: () => null, noteFor: () => null, noteTurnDispatched: () => {} },
      rewound: false, recovering: false, unsettled: "", recoveryLatestUserText: text, requeued: false,
      registration: undefined, continuation: undefined, opts: {}, cfg: {}, reactions: {}, guestSessions: new GuestSessions(), joinedRoomThreads: new Set(), threadSyncV2: null, accountNotices: { forTurn: () => ({ text: null, commit: () => {} }) }, modelContextWindow: 200_000, closes: { notes: () => [] },
      taskRecord: undefined, durableTaskRecordText: "",
      watch: undefined, watchdog: { watch() {} }, providerReload: { started: () => instance }, aboutYouPrompt: () => "", roomTaskThreads: () => new Set(), notOwnerChats: () => new Set(), privateWorkspace: false, supportsWorkspaceFiles: () => false, recallTurn, memoryLookup: {}, opensHostFiles: () => false, LIMIT_TRACK_DRIVERS: [],
      accounts: { snapshot: [] }, workerTurns: { capture, settled() {} },
      paneNoteTurnThreads: new Set(), routineTurnThreads: new Set(),
      persona: "Verify the delegated work.", cwd: ".", projectFolderPrompt: () => "", projectNotesPrompt: () => "",
      computerKind: undefined, integrations: {}, browserPrompt: () => "", coordinationPrompt: "", credentialPrompt: "", routinePrompt: "",
      commsDepth: 0, MAX_COMMS_DEPTH: 1,
      taskStatePrompt: "", reactPrompt: "", showImagePrompt: "", detailedRepliesEnabled: () => false,
      ALWAYS_REPLY_INSTRUCTIONS: "", DEFAULT_RULES: "", inAGroup: () => true, roomLocalBotId: undefined, accessRules: () => "", keepGoing: { rules: () => "" },
      skillInstructions: "", packagePlaybooks: "", harnessPlaybookPrompt: () => "", pcGit: { hint: () => false }, joinedLessons: () => "", tagged: [],
      graceInputs: {}, summaryGrace: {}, summarySkipped: false, codexHistory: false, logSummaryWait: () => {},
      seed: {}, systemSeed: undefined, systemSeeds: { set: () => ({}) },
      pendingInterruptThreads: { started: () => {} }, effort: undefined, leanStartup: false, appMaker: false, webhook: false, reportTurn: false, session: undefined, isUnattended: () => false, turnCwdByThread: new Map(),
      joinRunningTurn, guestTurnInput, runningTurnIdByThread: new Map(), wordlessReply: { dispatched() {} }, voiceRequests: new VoiceRequests(() => {}), voiceTurn, readOnly: false, keyModelMoves: new Map(),
    });
    store.markTaskDispatched(sender.id, threadId, instanceId, model);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(sender.id, threadId, instance, sendTurn.mock.calls.at(-1)![0],
      expect.any(Function), undefined);
    expect(capture.mock.invocationCallOrder[0]).toBeLessThan(sendTurn.mock.invocationCallOrder.at(-1)!);
    const cursor = sendTurn.mock.calls.at(-1)![0].resumeCursor ?? "new-provider-session";
    store.setResumeCursor(sender.id, instanceId, cursor, threadId);
    store.markResumeSeeded(sender.id, threadId, { instanceId, cursor, compactionId: null });
    return result;
  };

  if (midTurn) {
    expect((await send("Keep working while the peer verifies")).recycled).toBe(false);
    expect(sendTurn.mock.calls[0][0].resumeCursor).toBe("old-provider-session");
    store.setActivity(sender.id, "working", threadId);
  }
  finishDelegatedTurn(bus, delegated!, true, reply);
  const rows = store.messagesFor(threadId).filter((row) => row.comm?.taskId === queued.id && row.comm?.peer === "reply");
  expect(rows).toHaveLength(1);
  expect(rows[0].text).toBe(reply);
  expect(store.taskByThread(sender.id, threadId)?.mailUnread).toEqual([rows[0].id]);
  if (midTurn) {
    expect(sendTurn.mock.calls[0][0].text).not.toContain(reply);
    expect(wakeSender).not.toHaveBeenCalled();
    mail.settleMail(store, threadId, "turn-1", true);
    expect(mail.unreadMail(store, threadId).map((row) => row.id)).toEqual([rows[0].id]);
    store.setActivity(sender.id, "idle");
  }
  if (helper) {
    await send("Answer the teammate's question", true);
    expect(sendTurn.mock.calls.at(-1)![0].text).not.toContain("BEGIN-REPLY");
    expect(mail.unreadMail(store, threadId)).toHaveLength(1);
  }
  for (let i = 0; i < turns.PRE_COMPACT_TOOL_ROUND_LIMIT; i++) {
    store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: `Read: result-${i}`, ok: true } });
  }
  const recycled = await send("Use the delegated verification");
  expect(recycled).toMatchObject({ recycled: true, resume: false });
  const input = sendTurn.mock.calls.at(-1)![0];
  expect(input.resumeCursor).toBeUndefined();
  expect(input.text).toContain("Wink started a fresh provider session");
  expect(input.text.split(reply)).toHaveLength(2);
  expect(input.transcript.some((row) => row.text.includes(reply))).toBe(false);
  expect(store.messagesFor(threadId).find((row) => row.id === rows[0].id)?.comm?.read).toMatchObject({ state: "read", turnId: recycled.started.turnId, upto: reply.length });
  expect(mail.unreadMail(store, threadId)).toEqual([]);
  const next = await send("Continue after verification");
  expect(next).toMatchObject({ recycled: false, resume: true });
  const following = sendTurn.mock.calls.at(-1)![0];
  expect(following.resumeCursor).toBe("new-provider-session");
  expect(following.text).not.toContain(reply);
  expect(following.text).not.toContain("BEGIN-REPLY");
  expect(mail.mailForTurn(store, threadId)).toEqual([]);
  expect(sendTurn).toHaveBeenCalledTimes(midTurn || helper ? 3 : 2);
});
