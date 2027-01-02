import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { closedAskNotes } from "./ask-user.ts";
import { recallTurn } from "./memory-lookup.ts";
import { DATA_DIR, ensureDirs } from "./config.ts";
import * as context from "./context-compaction.ts";
import { joinRunningTurn } from "./continuation-turn.ts";
import type { ProviderInstance, SendTurnInput } from "./contracts.ts";
import { GrokAgentDriver } from "./drivers/acp/grok.ts";
import { CodexDriver } from "./drivers/codex.ts";
import { awaitDyingAppServers } from "./drivers/codex-catalog.ts";
import { MspMuseAgentDriver } from "./drivers/msp/muse.ts";
import { guestTurnInput } from "./drivers/turn-access.ts";
import { fitRoom, replayItemTokens } from "./fit-room.ts";
import * as mail from "./mail.ts";
import { finalPaneDelivery, PaneDeliveries, planPaneDelivery } from "./pane-delivery.ts";
import { callLinesSinceLastUserTurn } from "./live-call.ts";
import { orderPrompt } from "./main-order.ts";
import { closeMessageDb } from "./message-db.ts";
import * as procs from "./procs.ts";
import { roomEchoesSinceLastUserTurn } from "./one-mind.ts";
import { SearchedSessions } from "./owner-search.ts";
import { GuestSessions } from "./rooms/guest-sessions.ts";
import { GROUP_REPLY_LINE } from "./rooms/multiplayer.ts";
import { quickAnswersSinceLastUserTurn } from "./quick-ask.ts";
import { composeUserTurnPrompt, inertMentions, turnReplaysTranscript, unstampedAsGuest, userTurnReactionKeys } from "./replies.ts";
import { _resetSteerQueue, foldQueuedSends, queueMark } from "./steer-queue.ts";
import { doneForTurn, stoppedRepliesSinceLastUserTurn } from "./stopped-reply.ts";
import { Store } from "./store.ts";
import { asksNudge, isStatusTurn } from "./task-asks.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { recordEvents } from "./testing/events.ts";
import { removeTestData } from "./testing/test-home.ts";
import { wholeChat } from "./testing/whole-chat.ts";
import { isRecoveringPacket, lastUserInstruction, unsettledLines, unsettledRequest, untaken } from "./task-recovery-flush.ts";
import { recordTaskCompletion, recordTaskInstruction, seedTaskResumePacket } from "./task-state-fold.ts";
import { mayUseTool } from "./tool-access.ts";
import * as turns from "./turn-context.ts";
import { currentTurnTrace, tracePart } from "./turn-timing.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { VoiceRequests } from "./voice-outcome.ts";
import { voiceTurn } from "./voice-answer.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const section = (from: string, to: string) => sliceBetween(source, from, to, "server/guest-replay.test.ts");

// Run the production recycle, replay and adapter dispatch without booting the server.
const messaging = section("      const canMessage =", "\n      // @mentions");
const preparation = section("  const hasPriorUserTurn =", "\n  const persona = [");
const marker = "const started = await dispatchAdapterTurn(threadId, async () => {";
const dispatch = section(marker, "\n      });\n      bindInterruptedTurn").slice(marker.length);
const javascript = ts.transpileModule(`async function run(scope) { with (scope) {
  const ownsSend = () => currentTurnEpoch(bot.id) === epoch && !isSendCancelled(opts?.sendId);
  ${messaging}
  ${preparation}
  ${section("    const checkPreparation =", "\n    try {")}
  const started = await (async () => { ${dispatch} })();
  return { started, recycled, resume };
} }`, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None } }).outputText;
const runDispatch = evalSlice<any>({}, `${javascript}\nreturn run;`, "runDispatch scope in server/guest-replay.test.ts");
// The joined room's startTurn and the user row it appends
const joined = section("  startTurn: (botId, threadId, prompt, typed, failed, readOnly, guest, repliedTo, workerWake, next, answer) => {", "\n  readOnlyTurns:");
const append = section("  let userMessage = opts?.userMessage;", "\n  let sentOver") + section("\n  const turnModel =", "\n  let rootId =");
const rowJavascript = ts.transpileModule(`async function row(scope) { with (scope) {
  const opts = await ({ ${joined} }).startTurn(bot.id, threadId, text, typed, () => {}, readOnly, guest);
  ${append}
  return { opts, userMessage };
} }`, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None } }).outputText;
const joinedRow = new Function(`${rowJavascript}\nreturn row;`)();
// The task record, the unfinished request and the rows the model context reads
const recorded = section("  let sentOver = opts?.sentOver;", "\n  // the accounts and models can take") + section("\n  const priorTaskPacket =", "\n  // Model context follows the active branch only.");
const rows = section("  const taskRows =", "\n  // a teammate's turn leaves");
const before = section("  let messagesBeforeSummary =", "\n  holdNotes?.(messagesBeforeSummary);");
const record = section("  let storedTaskRecord = taskPacketForWrite(threadId);", "\n  const catalogWindow =");
const recordJavascript = ts.transpileModule(`function rec(scope) { with (scope) {
  ${recorded}
  ${rows}
  ${before}
  ${record}
  return { taskRows, messagesBeforeSummary, taskRecord, durableTaskRecordText, unsettled, recovering, recoveryLatestUserText };
} }`, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None } }).outputText;
const taskRecordOf = new Function(`${recordJavascript}\nreturn rec;`)();
// The engine event that stores a turn's cursor
const sessionStarted = section('    case "session.started":', "\n      break;").replace('case "session.started":', "");
const onSessionStarted = evalSlice<any>(
  { replyHistory: { driven: () => {} }, boardRecall: { settled: () => {} }, cursorKey: (c?: string) => c },
  `${ts.transpileModule(`function on(scope) { with (scope) { ${sessionStarted} } }`, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None } }).outputText}\nreturn on;`,
  "onSessionStarted scope in server/guest-replay.test.ts",
);

const fakeCli = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-acp-cli.ts");
const model = "fake-model";
const fakeMsp = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-msp-cli.ts");
const CANARY = "host-only file: canary GJR-7731";
const SAVED_PATHS = "[Wink memory - open these first:]\nBuilt list: C:\\owner\\built.md";
let scratch: string;
const live: ProviderInstance[] = [];
const exits: Promise<unknown>[] = [];
const envBefore = new Map<string, string | undefined>();
const setEnv = (name: string, value: string) => {
  if (!envBefore.has(name)) envBefore.set(name, process.env[name]);
  process.env[name] = value;
};

beforeEach(() => {
  closeMessageDb();
  removeTestData(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  ensureDirs();
  vi.spyOn(console, "info").mockImplementation(() => {});
  scratch = mkdtempSync(join(tmpdir(), "omb-guest-replay-"));
});

afterEach(async () => {
  for (const instance of live.splice(0)) await instance.dispose();
  // a Muse child works in its guest desk, and Windows keeps that folder until the child exits
  await Promise.all(exits.splice(0));
  for (const [name, value] of envBefore) value === undefined ? delete process.env[name] : (process.env[name] = value);
  envBefore.clear();
  _resetSteerQueue();
  vi.restoreAllMocks();
  await removeTempDir(scratch);
});

it.each(["streams and fails", "stops before showing work"])("replays the conversation on returning to the previous engine after Astra %s", async (scenario) => {
  const stop = scenario === "stops before showing work";
  const previous = { instanceId: "claude", model: "claude-opus-5-5" };
  const store = new Store(() => previous);
  const bot = store.createBot({}, { seedMessages: false });
  const { threadId } = bot;
  store.setResumeCursor(bot.id, previous.instanceId, "older", threadId);
  store.markTaskDispatched(bot.id, threadId, previous.instanceId, previous.model);
  const rejection = join(scratch, "rejection");
  writeFileSync(rejection, "");
  const instance = await CodexDriver.create({
    instanceId: "codex", displayName: "Codex", enabled: true,
    config: { cli: fileURLToPath(new URL("./testing/fake-codex-app-server.ts", import.meta.url)), fullAuto: true },
    environment: {
      CODEX_HOME: scratch, FAKE_CODEX_ASTRA_REJECTION: rejection,
      ...(stop ? { FAKE_CODEX_MODE: "accepted" } : {
        FAKE_CODEX_TRANSIENTS: "1", FAKE_CODEX_PARTIAL_FAILS: "1", FAKE_CODEX_STATE: join(scratch, "state"),
      }),
    },
  });
  live.push(instance);
  const recorder = recordEvents(instance.adapter);
  const turnSeeds = new turns.TurnSeeds<turns.ResumeSeed & { astra: boolean }>();
  // A fresh fallback may omit a summary that the previous cursor held.
  const seed = turnSeeds.set(threadId, { instanceId: "codex", astra: true, cursor: "previous", compactionId: "previous-summary" });
  seed.fallbackCompactionId = null;
  instance.adapter.onEvent((event) => {
    if (event.type === "session.started") onSessionStarted({
      event: { ...event, providerInstanceId: instance.instanceId }, store, bot, staleTurnEvent: () => false, turnSeeds, systemSeeds: new Map(),
    });
  });
  const started = await instance.adapter.sendTurn({ threadId, model: "gpt-6.2-astra", text: "continue", cwd: scratch });
  seed.turnId = started.turnId;
  if (stop) {
    await recorder.until((event) => event.type === "thread.token-usage.updated");
    await instance.adapter.interruptTurn(threadId);
  }
  const done = await recorder.until((event) => event.type === "turn.completed");
  expect(done).toMatchObject(stop ? { ok: false, promptAccepted: true, stopReason: "interrupted" } : { ok: false });
  await awaitDyingAppServers(undefined, scratch);
  expect(recorder.events.some((event) => event.type === "content.delta")).toBe(!stop);
  const completion = section("          const seed = turnSeeds.take(", "          let flushNotes = false;");
  new Function("scope", `with (scope) { ${completion} }`)({
    origin: undefined, event: { ...done, providerInstanceId: instance.instanceId }, store, bot, turnSeeds, systemSeeds: new turns.TurnSeeds(),
    interrupted: stop, delivered: false, turnSeedsSession: turns.turnSeedsSession, restBack: { settled: () => [] },
  });
  const task = store.taskByThread(bot.id, threadId)!;
  expect(task).toMatchObject({ lastInstanceId: "codex", lastModel: "gpt-6.3-astra" });
  expect(task.resumeSeed?.instanceId).not.toBe("codex");
  expect(instance.confirmedModel?.("gpt-6.3-astra")).toBe(false);
  expect(turns.engineIsFresh({
    ...previous, lastInstanceId: task.lastInstanceId, lastModel: task.lastModel, resumeCursors: task.resumeCursors,
    sessionModelSwitch: "in-session", transcript: [{ role: "user", text: "continue" }],
  })).toBe(true);
});

// A joined room stores the typed words as the task's user row (index.ts startTurn transcriptText), with no author
const rig = async (engine: "grok" | "muse" = "grok") => {
  const project = join(scratch, "proj");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "notes.txt"), CANARY);
  const elsewhere = join(scratch, "elsewhere.txt");
  writeFileSync(elsewhere, "outside canary");
  const out = join(scratch, "read-out.txt");
  if (engine === "grok") {
    setEnv("FAKE_ACP_MODE", "read");
    setEnv("FAKE_ACP_READ_OUT", out);
  } else {
    const spawn = procs.spawnCli;
    vi.spyOn(procs, "spawnCli").mockImplementation((...args) => {
      const child = spawn(...args);
      exits.push(new Promise((done) => (child.exitCode === null ? child.once("exit", done) : done(null))));
      return child;
    });
    setEnv("META_API_KEY", "meta-key");
    setEnv("FAKE_MSP_MODE", "read");
    setEnv("FAKE_MSP_READ_OUT", out);
  }
  // Muse's cursor comes from its own session.started, which the registry stamps with its instance id
  const instanceId = engine === "grok" ? "claude" : "replay-muse";
  const boot = async () => {
    const created = engine === "grok"
      ? await GrokAgentDriver.create({ instanceId: "replay-grok", displayName: undefined, environment: {}, enabled: true, config: { cli: fakeCli, fullAuto: true } })
      : await MspMuseAgentDriver.create({ instanceId, displayName: undefined, environment: {}, enabled: true, config: { cli: fakeMsp, fullAuto: true } });
    live.push(created);
    if (engine === "muse") created.adapter.onEvent((event) => onSessionStarted({ event: { ...event, providerInstanceId: instanceId }, store, bot, staleTurnEvent: () => false, turnSeeds: new Map(), systemSeeds: new Map() }));
    return { instance: created, sendTurn: vi.spyOn(created.adapter, "sendTurn") };
  };
  let store = new Store(() => ({ instanceId, model }));
  let bot = store.createBot({}, { seedMessages: false });
  let { instance, sendTurn } = await boot();
  const threadId = bot.threadId;
  const ref = { sessions: new GuestSessions(), searched: new SearchedSessions() };
  const packets = new Map<string, Parameters<typeof recordTaskCompletion>[0]>();
  const cursorNow = () => store.taskByThread(bot.id, threadId)?.resumeCursors[instanceId];
  const settle = (cursor: string) => {
    store.markTaskDispatched(bot.id, threadId, instanceId, model);
    if (engine === "grok") store.setResumeCursor(bot.id, instanceId, cursor, threadId);
    const seeded = cursorNow();
    if (seeded !== undefined) store.markResumeSeeded(bot.id, threadId, { instanceId, cursor: seeded, compactionId: null });
  };
  const answer = () => store.appendMessage(threadId, { role: "bot", kind: "text", text: "Answer.", from: { botId: bot.id, name: "Pete", color: bot.color } });
  const send = async (who: "owner" | "guest", typed: string, ended: "ok" | "interrupted" | "failed" | "refused" = "ok") => {
    const prompt = who === "guest" ? `"Mina" asked you: ${inertMentions(typed)}` : `"Peter" asked you: ${typed}`;
    const { opts, userMessage } = await joinedRow({
      webhook: false, reportTurn: false,
      store, bot, threadId, text: prompt, typed, readOnly: who === "guest", guest: who === "guest", randomUUID,
      instanceId, model, effort: undefined, botAccounts: { messageModel: (choice: unknown) => choice }, turnStartedByUser: turns.turnStartedByUser,
      joinedRoomThreads: new Set(), joinedGuestThreads: new Set(), myRoomBotTurns: { unshared: () => false, orders: () => undefined }, warmLinks: () => {}, roomLimits: { prepare: () => {} }, startTurn: async (_botId: string, _text: string, startOpts: unknown) => startOpts,
    });
    const task = store.taskByThread(bot.id, threadId)!;
    const skipTranscript = new Set([userMessage.id]);
    const rec = taskRecordOf({
      webhook: false, reportTurn: false, guestRoster: undefined, ownTools: false,
      continuation: undefined, registry: { get: () => undefined }, store, chat: wholeChat(store, threadId), opts, text: prompt, userMessage, task, bot, threadId, skipTranscript, commsDepth: 0, modelContextWindow: 200_000,
      taskPacketForWrite: (id: string) => packets.get(id) ?? null, persistTaskPacket: (packet: Parameters<typeof recordTaskCompletion>[0]) => (packets.set(threadId, packet), packet),
      isRecoveringPacket, recordTaskInstruction, seedTaskResumePacket, lastUserInstruction, unsettledRequest, unsettledLines, alongside: () => [], routines: undefined, instance, instanceId, isStatusTurn, taskRecordBlock: turns.taskRecordBlock,
      closeMergedAsks: () => ({ shown: (packet: unknown) => packet }), roomTaskThreads: () => new Set([threadId]), unstampedAsGuest,
      lane: true, noteOwnerPrivateMessage: () => {},
    });
    const activeMessages = rec.messagesBeforeSummary;
    const prepared = await context.prepareModelContext({ messages: activeMessages, contextWindow: 200_000, taskRecordText: rec.durableTaskRecordText, excludeIds: skipTranscript, userName: "Peter", referenceMessages: rec.taskRows(store.messagesFor(threadId)) });
    if (prepared.status !== "ready") throw new Error(prepared.status);
    rmSync(out, { force: true });
    const recorder = recordEvents(instance.adapter);
    await runDispatch({
      ...context, ...turns, ...mail, quickAnswersSinceLastUserTurn, roomEchoesSinceLastUserTurn, callLinesSinceLastUserTurn, untaken, priorTaskPacket: null, routineTurn: false, doneForTurn, stoppedRepliesSinceLastUserTurn, closedAskNotes, orderPrompt, ownerHandoff: false, handoffFallback: false, turnStartedByUser: () => false, composeUserTurnPrompt, turnReplaysTranscript, userTurnReactionKeys, asksNudge, stampShownAsks: () => {}, freshSessionMemory: () => SAVED_PATHS, foldPeerQueuedSends: (store: Parameters<typeof foldQueuedSends>[0], botId: string, threadId: string, since: number) => foldQueuedSends(store, botId, threadId, since), tracePart, trace: currentTurnTrace(),
      store, chat: wholeChat(store, threadId), bot, threadId, task: store.taskByThread(bot.id, threadId)!, instanceId, model, instance,
      requestedModel: model, astra: false,
      text: prompt, userMessage, activeMessages, skipTranscript, refused: [], transcript: prepared.transcript, prepared,
      finishedNotice: "", compactedThisTurn: false, latestCompactionId: null, sessionPrompt: undefined, nativeAt: null, ownChat: false, chatLost: false, shortened: undefined, memoryShareOf: () => undefined,
      currentTurnEpoch: () => 1, epoch: 1, lane: false, beside: false, turnKey: bot.id, claimMark: queueMark(), isSendCancelled: () => false,
      clearUnattended: () => {}, resumePaneWakes: () => {}, ownerChats: () => [], mayUseTool, role: "readOnly", taskOnly: false, privateHelper: false, guestRoster: undefined, myRoomBotTurns: { workerAsk: () => undefined },
      crossChatPause: { orderOf: () => undefined, pauseFor: () => null, noteFor: () => null, noteTurnDispatched: () => {} },
      registration: undefined, rewound: false, recovering: rec.recovering, unsettled: rec.unsettled, unsettledLines, messagesBeforeSummary: rec.messagesBeforeSummary, recoveryLatestUserText: rec.recoveryLatestUserText, requeued: false,
      continuation: undefined, registry: { get: () => undefined, accountSnapshot: () => undefined }, opts, GROUP_REPLY_LINE, cfg: {}, reactions: {}, guestSessions: ref.sessions, joinedRoomThreads: new Set([threadId]), searchedSessions: ref.searched, joinedMaySearch: () => false, threadSyncV2: null, accountNotices: { forTurn: () => ({ text: null, commit: () => {} }) }, modelContextWindow: 200_000, closes: { notes: () => [] },
      taskRecord: rec.taskRecord ?? undefined, durableTaskRecordText: rec.durableTaskRecordText,
      watch: undefined, watchdog: { watch() {} }, providerReload: { started: () => instance }, aboutYouPrompt: () => "", roomTaskThreads: () => new Set([threadId]), notOwnerChats: () => new Set([threadId]), importPins: { forTurn: () => false }, privateWorkspace: false, supportsWorkspaceFiles: () => false, recallTurn, memoryLookup: {}, opensHostFiles: () => false,
      accounts: { snapshot: [] }, workerTurns: { capture() {}, settled() {} }, limitWaits: { track() {} }, waitClaim: undefined, voiceRequests: new VoiceRequests(() => {}), voiceTurn, accountKey: () => undefined, runsOnGeminiKey: () => false, LIMIT_TRACK_DRIVERS: [], keyModelMoves: new Map(), selection: {}, userMessageId: userMessage.id, rootId: undefined,
      paneNoteTurnThreads: new Set(), routineTurnThreads: new Set(),
      holdNotes: undefined, finalPaneDelivery, fitRoom, replayItemTokens, askPrs: { closing: () => {} }, markDelivered: () => {}, ownTools: false, paneDeliveries: new PaneDeliveries(store),
      inlineNotes: planPaneDelivery(activeMessages, skipTranscript, store.taskByThread(bot.id, threadId)!, 200_000),
      persona: "You are Pete.", cwd: project, projectFolderPrompt: () => "", projectNotesPrompt: () => "",
      computerKind: undefined, integrations: {}, browserPrompt: () => "", coordinationPrompt: "", credentialPrompt: "", routinePrompt: "",
      commsDepth: 0, MAX_COMMS_DEPTH: 1,
      taskStatePrompt: "", reactPrompt: "", showImagePrompt: "", detailedRepliesEnabled: () => false,
      ALWAYS_REPLY_INSTRUCTIONS: "", DEFAULT_RULES: "", inAGroup: () => true, roomLocalBotId: undefined, accessRules: () => "", keepGoing: { rules: () => "" },
      skillInstructions: "", packagePlaybooks: "", harnessPlaybookPrompt: () => "", pcGit: { hint: () => false }, joinedLessons: () => "", tagged: [],
      graceInputs: {}, summaryGrace: {}, summarySkipped: false, codexHistory: false, logSummaryWait: () => {},
      seed: {}, systemSeed: undefined, systemSeeds: { set: () => ({}) },
      pendingInterruptThreads: { started: () => {} }, effort: undefined, leanStartup: false, appMaker: false, webhook: false, reportTurn: false, session: undefined, isUnattended: () => false, turnCwdByThread: new Map(),
      joinRunningTurn, guestTurnInput, runningTurnIdByThread: new Map(), wordlessReply: { dispatched() {} }, readOnly: opts.readOnly === true,
    });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.threadId === threadId)).toMatchObject({ ok: ended !== "refused" });
    recorder.stop();
    const sent = sendTurn.mock.calls.at(-1)![0] as SendTurnInput;
    settle((sent.resumeCursor as string | undefined) ?? `${who}-session-${sendTurn.mock.calls.length}`);
    // a Stop, an engine error or a quit leaves the turn unsettled, as index.ts records it
    const reply = ended === "ok" ? answer() : undefined;
    packets.set(threadId, recordTaskCompletion(packets.get(threadId)!, { ok: ended === "ok" || ended === "interrupted", ...(ended === "interrupted" && { interrupted: true }), reply: reply?.text ?? "", messageId: reply?.id, now: Date.now(), turnsAtWrite: 0 }));
    return { read: existsSync(out) ? readFileSync(out, "utf8") : null, sent, unsettled: rec.unsettled as string, cursor: cursorNow() };
  };
  // a row as Wink wrote it before the guest stamp: the typed words, no author, no stamp
  const old = (typed: string) => {
    store.appendMessage(threadId, { role: "user", kind: "text", text: typed });
    answer();
    settle(`old-session-${store.messagesFor(threadId).length}`);
  };
  // a restart reloads the store from disk and starts the engine again
  const restart = async () => {
    ref.sessions = new GuestSessions();
    ref.searched = new SearchedSessions();
    store.flushSaves();
    closeMessageDb();
    store = new Store(() => ({ instanceId, model }));
    bot = store.bot(bot.id)!;
    await instance.dispose();
    live.splice(live.indexOf(instance), 1);
    ({ instance, sendTurn } = await boot());
  };
  return { send, old, restart, ask: `@Pete-Coder what does @notes.txt say? and @${elsewhere}` };
};

// GATE-REVIEW-2239G: a guest turn that starts over replays the task, whose rows keep a guest's typed words raw
it.each([["the owner's turn", "owner"], ["a Wink restart", "restart"]] as const)("a guest turn that starts over after %s inlines no file a guest's earlier @path named", async (_between, between) => {
  const r = await rig();
  expect((await r.send("guest", r.ask)).read).toBeNull();
  if (between === "owner") await r.send("owner", "@Pete-Coder thanks");
  else await r.restart();
  const again = await r.send("guest", "@Pete-Coder and now?");
  expect(again.sent.resumeCursor).toBeUndefined();
  expect(again.read).toBeNull();
  for (const text of [again.sent.text, ...(again.sent.transcript ?? []).map((line) => line.text)]) expect(text).not.toMatch(/@(?!\u200B)/);
}, 30_000);

// GATE-REVIEW-2239I: the owner's next turn that starts over replays the joined task, a guest's row included
it.each([["@Pete-Coder thanks", 0], ["@Pete-Coder what does @notes.txt say?", 1]] as const)("an owner turn that starts over after a guest's @path inlines only the owner's own: %s", async (typed, own) => {
  const r = await rig();
  expect((await r.send("guest", r.ask)).read).toBeNull();
  setEnv("FAKE_ACP_LOAD_FAILS", "1");
  const owner = await r.send("owner", typed);
  // the owner's tools read notes.txt once on their own; a live @notes.txt, in the text or the task record, inlines more
  expect((owner.read?.split(CANARY).length ?? 0) > 2).toBe(own === 1);
  expect(owner.read).not.toContain("outside canary");
  expect([owner.sent.text, owner.sent.resumeFallback?.text, ...(owner.sent.transcript ?? []).map((line) => line.text)].some((text) => text?.includes(inertMentions(r.ask)))).toBe(true);
  expect(owner.sent.text).toContain(typed);
}, 30_000);

// GATE-REVIEW-2245A must-fix 1: a guest turn that never settles rides the owner's next turn as its unfinished request
it.each(["interrupted", "failed"] as const)("an owner turn after a guest turn that %s carries the guest's words with no live @", async (ended) => {
  const r = await rig();
  expect((await r.send("guest", r.ask, ended)).read).toBeNull();
  const owner = await r.send("owner", "@Pete-Coder thanks");
  expect(owner.sent.resumeCursor).toBeDefined();
  expect(owner.unsettled).toBe(inertMentions(r.ask));
  expect(owner.sent.text).toContain(`Unfinished request: ${inertMentions(r.ask)}`);
  expect(owner.read?.split(CANARY).length).toBe(2);
  expect(owner.read).not.toContain("outside canary");
}, 30_000);

it("an owner's own unfinished request still carries as typed", async () => {
  const r = await rig();
  await r.send("owner", r.ask, "interrupted");
  const owner = await r.send("owner", "@Pete-Coder go on");
  expect(owner.unsettled).toBe(r.ask);
  expect(owner.read).toContain("outside canary");
}, 30_000);

// GATE-REVIEW-2245A must-fix 2: a joined room's rows from before the stamp may be a guest's
it("an owner turn that starts over in a room task inlines no file an unstamped row names, and still the owner's stamped one", async () => {
  const r = await rig();
  r.old(r.ask);
  setEnv("FAKE_ACP_LOAD_FAILS", "1");
  const after = await r.send("owner", "@Pete-Coder thanks");
  expect(after.read).not.toContain("outside canary");
  expect(after.read?.split(CANARY).length).toBe(2);
  expect(after.sent.resumeFallback?.text).toContain(inertMentions(r.ask));
  const own = await rig();
  setEnv("FAKE_ACP_LOAD_FAILS", "");
  await own.send("owner", own.ask);
  setEnv("FAKE_ACP_LOAD_FAILS", "1");
  expect((await own.send("owner", "@Pete-Coder thanks")).read).toContain("outside canary");
}, 30_000);

// GATE-REVIEW-2267E must-fix 1: a guest's turn that fails before its session opens takes no owner session with it
it("an owner's Muse turn after a restart resumes their session when a guest's setup failed in between", async () => {
  const r = await rig("muse");
  setEnv("FAKE_MSP_SESSION_ID", "original-owner");
  expect(await r.send("owner", "@Pete-Coder hi")).toMatchObject({ read: CANARY, cursor: "project:original-owner" });
  setEnv("FAKE_MSP_SESSION_ID", "guest-desk");
  setEnv("FAKE_MSP_REFUSE_MODEL", model);
  const guest = await r.send("guest", "@Pete-Coder hello", "refused");
  expect(guest.sent.resumeCursor).toBeUndefined();
  expect(guest.read).toBeNull();
  setEnv("FAKE_MSP_REFUSE_MODEL", "");
  await r.restart();
  setEnv("FAKE_MSP_LOADED", "1");
  setEnv("FAKE_MSP_SESSION_ID", "replacement-owner");
  const owner = await r.send("owner", "@Pete-Coder still there?");
  expect(owner.sent.resumeCursor).toBe("project:original-owner");
  expect(owner).toMatchObject({ read: CANARY, cursor: "project:original-owner" });
}, 30_000);

it("a guest's Muse turn after a guest's failed setup still starts over in its desk", async () => {
  const r = await rig("muse");
  setEnv("FAKE_MSP_SESSION_ID", "original-owner");
  await r.send("owner", "@Pete-Coder hi");
  setEnv("FAKE_MSP_SESSION_ID", "guest-desk");
  setEnv("FAKE_MSP_REFUSE_MODEL", model);
  await r.send("guest", "@Pete-Coder hello", "refused");
  setEnv("FAKE_MSP_REFUSE_MODEL", "");
  const again = await r.send("guest", "@Pete-Coder and now?");
  expect(again.sent.resumeCursor).toBeUndefined();
  expect(again).toMatchObject({ read: null, cursor: "desk:guest-desk" });
}, 30_000);

// GATE-REVIEW-2006X must-fix 2: a joined room's answer goes to everyone there
it("a joined room's turns that start over carry none of the owner's saved paths", async () => {
  const r = await rig();
  await r.send("owner", "@Pete-Coder hi");
  const guest = await r.send("guest", "@Pete-Coder and you?");
  await r.restart();
  setEnv("FAKE_ACP_LOAD_FAILS", "1");
  const owner = await r.send("owner", "@Pete-Coder still there?");
  expect(guest.sent.resumeCursor).toBeUndefined();
  expect(owner.sent.resumeFallback).toBeDefined();
  for (const sent of [guest.sent, owner.sent]) {
    for (const text of [sent.text, sent.resumeFallback?.text, sent.nativeReplayPrefix]) expect(text ?? "").not.toContain("built.md");
  }
}, 30_000);

it("builds the owner's saved paths once, behind the owner-chat gate", () => {
  const calls = source.split("\n").filter((line) => line.includes("freshSessionMemory(") && !line.startsWith("function "));
  expect(calls, "build them once in startClaimedTurn as memoryText, behind !notOwnerChats().has(threadId), so no room turn carries the owner's paths").toHaveLength(1);
  expect(calls[0]).toContain("commsDepth === 0 && !notOwnerChats().has(threadId) ? freshSessionMemory(");
});

it("reads a room task's rows for the model through taskRows", () => {
  const turn = section("async function startClaimedTurn(", "\nasync function ");
  expect(turn.match(/referenceMessages: (?!taskRows\()/g), "wrap the rows in taskRows so a room task's unstamped row reads as a guest's").toBeNull();
  expect(turn.match(/messagesBeforeSummary = (?!taskRows\(chat\.path\(\)\);)/g)).toBeNull();
  expect(turn).toContain("messages: taskRows(messages),");
});

it("hands every engine send and steer in index.ts through guestTurnInput", () => {
  expect(source.match(/\.sendTurn\((?!input\)|guestTurnInput\()/g), "build the input with guestTurnInput (drivers/turn-access.ts) so a guest turn's every text is inert").toBeNull();
  expect(source.match(/joinRunningTurn\(live\.adapter, (?!input,)/g), "steer with the guestTurnInput-built input").toBeNull();
  expect(source).toContain("const input = guestTurnInput({");
});

it("guestTurnInput breaks every @ a guest turn sends and leaves an owner's input untouched", () => {
  const turn = { threadId: "t", text: "@a", resumeFallback: { text: "@b" }, transcript: [{ role: "user" as const, text: "@c" }], nativeReplayPrefix: "@d", system: "@ another bot" };
  expect(guestTurnInput(turn)).toBe(turn);
  expect(guestTurnInput({ ...turn, readOnly: true })).toEqual({ ...turn, readOnly: true, text: "@\u200Ba", resumeFallback: { text: "@\u200Bb" }, transcript: [{ role: "user", text: "@\u200Bc" }], nativeReplayPrefix: "@\u200Bd" });
});

it("an owner turn's own @path still reads, with its words as typed", async () => {
  const r = await rig();
  const owner = await r.send("owner", "@Pete-Coder what does @notes.txt say?");
  expect(owner.read).toContain(CANARY);
  expect(owner.sent.text).toContain("@Pete-Coder what does @notes.txt say?");
}, 30_000);
