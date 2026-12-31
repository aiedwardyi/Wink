import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

import { wasTyped } from "../shared/live-call.ts";
import * as recovery from "./task-recovery-flush.ts";
import { pathSince } from "./bot-chat-routes.ts";
import { startQueuedTurn, writeChatError } from "./chat-error.ts";
import { rootForStart } from "./comms-root.ts";
import { applySyncedRows } from "./message-db.ts";
import { answerBeforeQueue, joinQueuedAnswer } from "./owed-reply.ts";
import { watchPeerTurn } from "./peer-takeover.ts";
import { applyPendingModel } from "./pending-model.ts";
import { _resetPeerUserReplies, beginPeerUserReply, cancelPeerUserReplies, drainPeerUserReplies, settlePeerUserReplies } from "./peer-user-reply.ts";
import { cancelQuickAsks } from "./quick-ask.ts";
import {
  _resetSteerQueue,
  cancelQueuedSends,
  cancelSteeredMessage,
  continueQueuedDrainIfIdle,
  drainSteeredMessages,
  hasQueuedPrivateSends,
  hasQueuedSendBefore,
  queueMark,
  queueSteeredMessage,
} from "./steer-queue.ts";
import { Store, type BotRecord, type Message } from "./store.ts";
import { traceClaimedTurn } from "./turn-timing.ts";
import { VoiceRequests } from "./voice-outcome.ts";
import { countRows } from "./testing/count-rows.ts";
import { evalSlice } from "./testing/source-slice.ts";
import { ownLineDeps } from "./testing/own-lines.ts";

// Windows CI checks out CRLF; the slice markers below are written with \n.
const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "index.ts"), "utf8").replace(/\r\n/g, "\n");
const parsed = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);

function load(name: string, deps: Record<string, unknown>, file = parsed) {
  deps = { ...ownLineDeps(deps), ...deps };
  const node = file.statements.find((statement) =>
    (ts.isFunctionDeclaration(statement) && statement.name?.text === name)
    || (ts.isVariableStatement(statement) && statement.declarationList.declarations.some((item) => item.name.getText(file) === name)));
  if (!node) return undefined;
  const javascript = ts.transpileModule(node.getText(file), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  return evalSlice<any>(deps, `${javascript}\nreturn ${name};`, `load("${name}") deps in server/task-resume.test.ts`);
}

function route(pattern: string, deps: Record<string, unknown>, binding = "m", end = "\n    m = path.match(") {
  const from = source.indexOf(`    ${binding} = path.match(${pattern});`);
  expect(from).toBeGreaterThan(0);
  const body = source.slice(from, source.indexOf(end, from + 1));
  const javascript = ts.transpileModule(`async function invoke(path) { const req = {}; const res = {}; const method = "POST"; let m; ${body} }`, {
    compilerOptions: { target: ts.ScriptTarget.ESNext },
  }).outputText;
  return evalSlice<any>(deps, `${javascript}\nreturn invoke;`, `route(${pattern}) deps in server/task-resume.test.ts`);
}

const groupSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "group-routes.ts"), "utf8");
const groupParsed = ts.createSourceFile("group-routes.ts", groupSource, ts.ScriptTarget.Latest, true);

function groupRoute(name: string, deps: Record<string, unknown>) {
  const find = (node: ts.Node): ts.ArrowFunction | undefined =>
    ts.isPropertyAssignment(node) && node.name.getText(groupParsed) === name && ts.isArrowFunction(node.initializer)
      && node.initializer.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)
      ? node.initializer
      : ts.forEachChild(node, find);
  const handler = find(groupParsed);
  expect(handler).toBeDefined();
  const params = handler!.parameters.map((parameter) => parameter.name.getText(groupParsed)).join(", ");
  const javascript = ts.transpileModule(`async function ${name}(${params}) ${handler!.body.getText(groupParsed)}`, {
    compilerOptions: { target: ts.ScriptTarget.ESNext },
  }).outputText;
  const scope = { ...deps, deps };
  return evalSlice<any>(scope, `${javascript}\nreturn ${name};`, `groupRoute("${name}") deps in server/task-resume.test.ts`);
}

const botChatSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "bot-chat-routes.ts"), "utf8");
const botChatParsed = ts.createSourceFile("bot-chat-routes.ts", botChatSource, ts.ScriptTarget.Latest, true);

function botChatRoute(name: string, deps: Record<string, unknown>) {
  const find = (node: ts.Node): ts.ArrowFunction | undefined =>
    ts.isPropertyAssignment(node) && node.name.getText(botChatParsed) === name && ts.isArrowFunction(node.initializer)
      && node.initializer.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)
      ? node.initializer
      : ts.forEachChild(node, find);
  const handler = find(botChatParsed);
  expect(handler).toBeDefined();
  const params = handler!.parameters.map((parameter) => parameter.name.getText(botChatParsed)).join(", ");
  // Stop shares these with an edit
  const shared = name === "interrupt" ? botChatSource.slice(botChatSource.indexOf("  const stopTarget ="), botChatSource.indexOf("  const taskFrame =")) : "";
  const javascript = ts.transpileModule(shared + `async function ${name}(${params}) ${handler!.body.getText(botChatParsed)}`, {
    compilerOptions: { target: ts.ScriptTarget.ESNext },
  }).outputText;
  const scope = { ...deps, deps, instanceForBot: (bot: BotRecord) => (deps.registry as { get(id: string): unknown }).get(bot.modelSelection.instanceId) };
  return evalSlice<any>(scope, `${javascript}\nreturn ${name};`, `botChatRoute("${name}") deps in server/task-resume.test.ts`);
}

function interruptRig() {
  const interruptedTurnIds = new Set<string>();
  const liveTurnIdByThread = new Map<string, string>();
  const settledTurnIdByThread = new Map<string, string>();
  const pendingInterruptThreads = load("pendingInterruptThreads", { PendingTurnInterrupts: recovery.PendingTurnInterrupts, interruptedTurnIds });
  const deps = { roomReplies: new Map(), roomTurnLines: new Map(), store: { groupByThread: () => undefined }, myRoomBotTurns: { interrupted() {} }, roomLimits: { cancelSlot() {} }, interruptedTurnIds, liveTurnIdByThread, runningTurnIdByThread: new Map(), pendingInterruptThreads, turnInterruptedAt: new Map(), tickTurnClock: () => 1, importGate: { stop() {} }, forumTurnWatcher: { turnStopped() {} }, voiceRequests: new VoiceRequests(() => {}) };
  return {
    interruptedTurnIds,
    liveTurnIdByThread,
    settledTurnIdByThread,
    started: (threadId: string, botId: string, epoch: number) => pendingInterruptThreads.started?.(threadId, botId, epoch),
    mark: load("markThreadInterrupted", deps),
    bind: load("bindInterruptedTurn", deps),
    stale: load("staleTurnEvent", { interruptedTurnIds, liveTurnIdByThread, settledTurnIdByThread, disownedTurnIds: new Set() }),
  };
}

function rig(options: { preparing?: boolean; live?: boolean; error?: Error; rejectBusy?: boolean; room?: boolean; priorRoom?: boolean; routine?: boolean } = {}) {
  let finishPreparation!: () => void;
  const preparation = new Promise<void>((resolve) => { finishPreparation = resolve; });
  const claims = new Map<string, string>();
  const interrupts = interruptRig();
  let epoch = 0;
  let live = options.live ?? false;
  let summarized = false;
  const starts: string[] = [];
  const frames: Record<string, unknown>[] = [];
  const messages: Message[] = [];
  const bot = {
    id: "bot-1", threadId: "thread-1", busy: false,
    modelSelection: { instanceId: "fake", model: "fake" },
  } as BotRecord;
  const group = { id: "group-1", threadId: bot.threadId, busyBotId: null };
  const groupQueues = new Map<string, Promise<void>>();
  const groupTaskResumes = new Map();
  const operations: { cancelled: boolean }[] = [];
  const routineRun = { id: "run-1", botId: "bot-1", status: "running", sourceThreadId: "thread-1" };
  let finishRoom!: () => void;
  let finishPriorRoom!: () => void;
  const store = {
    bot: () => bot,
    botByThread: () => bot,
    taskByThread: () => ({ threadId: bot.threadId }),
    conversationForBot: () => ({ bot, group: options.room ? group : undefined }),
    group: () => group,
    groupByThread: () => options.room ? group : undefined,
    groups: [],
    patchBot: (_id: string, patch: Partial<BotRecord>) => Object.assign(bot, patch),
    messagesFor: () => messages,
    unansweredAsks: () => [],
    loaded: () => true,
    onActivePath: (_threadId: string, ids: Iterable<string>) => new Set(ids),
    activePathBack: () => messages.toReversed(),
    findLast: (_threadId: string, matches: (message: Message) => boolean) => messages.findLast(matches),
    activePath: () => messages,
    appendMessage: (_threadId: string, message: Omit<Message, "id" | "at">) => {
      const appended = { ...message, id: `m${messages.length}`, at: 0 };
      messages.push(appended);
      return appended;
    },
    patchMessage: () => null,
  };
  const busyRejection = (message: string) => Object.assign(new Error(message), { status: 409, code: "BOT_BUSY" });
  const isBusyRejection = (error: { code?: string }) => error?.code === "BOT_BUSY";
  const botHasActiveTurn = () => claims.size > 0 || bot.busy || live;
  let drainQueuedSends = () => {};
  const paneWake = { settled: vi.fn() };
  let rejectBusy = options.rejectBusy ?? false;
  const startTurn = load("startTurn", {
    store,
    applyPendingModel,
    traceClaimedTurn,
    tryClaimTurnStart: (botId: string, threadId: string) => {
      if (claims.has(botId)) return false;
      claims.set(botId, threadId);
      return true;
    },
    busyRejection, isBusyRejection, voiceRequests: new VoiceRequests(() => {}),
    startClaimedTurn: async (_botId: string, text: string) => {
      const turnEpoch = epoch;
      if (text === "original") {
        await preparation;
        summarized = true;
        if (turnEpoch !== epoch) return { cancelled: true };
      }
      if (rejectBusy) {
        rejectBusy = false;
        live = true;
        throw busyRejection("still stopping");
      }
      if (options.error) throw options.error;
      starts.push(text);
      bot.busy = true;
      interrupts.started(bot.threadId, bot.id, turnEpoch);
      interrupts.bind(bot.threadId, `turn-${starts.length}`, bot.id, turnEpoch);
      return {};
    },
    turnStartClaims: claims, preparingSends: new Map(),
    broadcast: (frame: Record<string, unknown>) => frames.push(frame), wireBot: ({ id }: { id: string }) => ({ id }),
    takeStartingHold: () => () => {},
    queueMicrotask,
    continueQueuedDrainIfIdle,
    summaryBuild: { onSettled: vi.fn() }, restBack: { onSettled: vi.fn() },
    drainQueuedSends: () => drainQueuedSends(),
    paneWake,
    botHasActiveTurn,
  });
  const noop = () => {};
  const taskResumes = load("taskResumes", {
    TaskResumeScheduler: recovery.TaskResumeScheduler,
    rootForStart,
    groupTaskResumes,
    roomLanes: { free: () => !botHasActiveTurn() },
    botHasActiveTurn,
    hasQueuedSendBefore,
    store,
    startTurn,
    resumePaneWakes: noop, cancelUsageWait: noop, taskPacketForWrite: () => null,
    TASK_RESUME_PROMPT: "resume",
    isBusyRejection,
    broadcast: (frame: Record<string, unknown>) => frames.push(frame),
    queueMicrotask,
    drainQueuedSends: () => drainQueuedSends(),
    runGroupMemberTurn: async (_groupId: string, _threadId: string, _botId: string, _hop: number, _spoken: Set<string>, prompt: string) => {
      await startTurn(bot.id, prompt, { threadId: bot.threadId });
      await new Promise<void>((resolve) => { finishRoom = resolve; });
    },
  });
  drainQueuedSends = load("drainQueuedSends", {
    roomReplies: { wake: noop }, ownerPosts: { deliver: noop },
    myRoomBotTurns: { drain: noop },
    taskResumes, store, drainPeerUserReplies, answerBeforeQueue, joinQueuedAnswer, hasQueuedPrivateSends, drainSteeredMessages, continueQueuedDrainIfIdle, startTurn, botHasActiveTurn,
    startQueuedTurn, writeChatError, terminalBridgeAccess: null, isSendCancelled: () => false,
    markChatLatency: noop, drainWaitingOn: noop, commsBus: {}, approvalBus: {}, runDelegatedTurn: noop, roomLanes: { free: () => false },
  });
  const { groupLines } = ownLineDeps({ store, groupQueues });
  if (options.priorRoom) {
    // the bot's own earlier turn, the one Resume has to wait for
    const line = groupLines.take(group.id, bot.id);
    groupLines.track(group.id, new Promise<void>((resolve) => { finishPriorRoom = () => { line.release(); resolve(); }; }));
  }
  const startGroupCardContinuation = load("startGroupCardContinuation", {
    store, groupTaskResumes, groupQueues,
    beginGroupTurnOperation: () => { const operation = { cancelled: false }; operations.push(operation); return operation; },
    finishGroupTurnOperation: () => {},
    drainQueuedSends: () => drainQueuedSends(),
    runGroupMemberTurn: () => startTurn(bot.id, "resume"),
  });
  const resumeDeps = {
    store, startTurn, taskResumes, queueMark, drainQueuedSends, startGroupCardContinuation,
    groupIsWorking: () => claims.size > 0 || groupTaskResumes.size > 0,
    json: (_res: unknown, status: number, body: unknown) => ({ status, body }),
    taskPacketForWrite: () => ({ flushReason: "stop" }),
    isRecoveryFlushReason: () => true,
    isCompletedTaskRecord: () => false,
    cutOffBots: () => [], settleGroupRecovery: noop,
    resumePaneWakes: noop, cancelUsageWait: noop,
    TASK_RESUME_PROMPT: "resume",
  };
  const invoke = route('/^\\/api\\/bots\\/([\\w-]+)\\/tasks\\/([\\w-]+)\\/resume$/', { ...resumeDeps, botChatRoutes: { resumeTask: botChatRoute("resumeTask", resumeDeps) } });
  const interruptRoutineTurn = load("interruptRoutineTurn", {
    store, roomReplies: { slot: (threadId: string) => threadId }, runningTurnIdByThread: new Map(), turnStartClaims: claims, turnDispatchedAt: new Map(),
    bumpTurnEpoch: () => ++epoch, currentTurnEpoch: () => epoch, markThreadInterrupted: interrupts.mark,
    botAccounts: { instance: () => undefined }, closeOpenApprovals: noop,
    releaseInterruptedBot: () => { bot.busy = false; },
  });
  const cancelRoutine = async () => {
    routineRun.status = "cancelled";
    await interruptRoutineTurn(bot.id, routineRun.sourceThreadId, "maus");
    return routineRun;
  };
  const latestStop = new WeakMap();
  let stopBody = {};
  const stopDeps = {
    dispatchKey: () => "current",
    store, taskResumes, botHasActiveTurn, cancelPeerUserReplies, cancelQueuedSends, cancelQuickAsks,
    latestStop, beginStop: load("beginStop", { latestStop }, botChatParsed), dispatchedAt: () => undefined,
    turnStartClaims: claims,
    broadcast: (frame: Record<string, unknown>) => frames.push(frame),
    readBody: async () => stopBody,
    routines: {
      activeRunForBot: () => options.routine && routineRun.status === "running" ? routineRun : null,
      cancelRun: cancelRoutine,
    },
    runThread: (run: typeof routineRun) => run.sourceThreadId,
    registry: { get: () => undefined },
    bumpTurnEpoch: () => ++epoch,
    markThreadInterrupted: interrupts.mark,
    flushInterruptedTask: noop, closeOpenApprovals: noop, cancelUsageWait: noop, clearSendRunning: noop,
    releaseInterruptedBot: () => { bot.busy = false; },
    json: (_res: unknown, status: number, body: unknown) => ({ status, body }),
  };
  const stop = route('/^\\/api\\/bots\\/([\\w-]+)\\/interrupt$/', { ...stopDeps, botChatRoutes: { interrupt: botChatRoute("interrupt", stopDeps) } });
  const cancelRun = route('/^\\/api\\/routine-runs\\/([\\w-]+)\\/(cancel|seen)$/', {
    routines: { cancelRun: cancelRoutine },
    json: (_res: unknown, status: number, body: unknown) => ({ status, body }),
  }, "const runMatch", "\n\n");
  const subscriber = source.slice(source.lastIndexOf("bus.subscribe(", source.indexOf("providerReload.settled(event.threadId)")));
  const fold = ts.transpileModule(subscriber.slice(0, subscriber.indexOf('\n});') + 4), {
    compilerOptions: { target: ts.ScriptTarget.ESNext },
  }).outputText;
  let settle!: (event: { type: string; threadId: string }) => void;
  const deps = {
    roomReplies: new Map(), roomLimits: { holdingSlot: () => false },
    bus: { subscribe: (fn: typeof settle) => { settle = fn; } }, providerReload: { settled: noop }, replacedCompletions: new WeakSet(),
    paneOwners: { settled: noop }, workerTurns: { capture() {}, settled() {} }, heldSpawns: { settled: noop }, drainQueuedSends, paneWake, routines: { tick: noop },
    followPendingSyncImports: noop, store, syncMemory: noop, publishSettledTurn: noop,
  };
  evalSlice(deps, fold, "rig fold deps in server/task-resume.test.ts");
  const deleteDeps = {
    roomReplies: { active: () => [] },
    bus: { divertedThreads: () => [] },
    botAccounts: { instance: () => undefined },
    registry: { get: () => undefined }, store: { ...store, deleteBot: noop }, removeTries: noop,
    stopScreenPoller: noop, activeVpsThreads: new Map(), routines: { disableForBot: noop }, webhooks: { disableForBot: noop },
    lastReply: new Map(), cancelPeerApprovalsFor: noop, discardDelegations: noop, commsBus: {}, discardDelegationsFrom: noop,
    computerControl: { forget: noop }, paneWake: { forgetBot: noop }, heldSpawns: { forget: noop }, taskResumes, accountNotices: { forget: noop }, limitWaits: { cancel: noop }, keyModelMoves: new Map(),
    perBotLocalVmTarget: () => ({ key: "vm" }), localVmIdles: new Map(), warmPool: { retire: noop },
    EVENTS_DIR: "events", NATIVE_DIR: "native", join: (...parts: string[]) => parts.join("/"), removeRotatingLog: noop,
  };
  const deleteBotFully = load("deleteBotFully", { ...deleteDeps, stopBotWork: load("stopBotWork", deleteDeps) });
  const original = options.preparing ? startTurn(bot.id, "original") : Promise.resolve();
  const groupStopDeps = {
    store, taskResumes,
    readBody: async () => stopBody,
    groupDispatchKey: () => "current",
    roomStops: new Map(),
    cancelGroupTurnOperations: () => operations.forEach((operation) => { operation.cancelled = true; }),
    cancelQueuedRoomParticipations: noop,
    registry: { get: () => undefined },
    closeOpenApprovals: noop,
    json: (_res: unknown, status: number, body: unknown) => ({ status, body }),
  };
  const routes = { stopGroup: groupRoute("stopGroup", groupStopDeps) };
  const stopGroup = route('/^\\/api\\/groups\\/([\\w-]+)\\/interrupt$/', {
    ...groupStopDeps,
    groupRoutes: { interrupt: groupRoute("interrupt", { ...groupStopDeps, routes }) },
  });
  return {
    bot, starts, frames, messages, interrupts, routineRun,
    resume: () => invoke("/api/bots/bot-1/tasks/thread-1/resume"),
    stop: (body = {}) => { stopBody = body; return stop("/api/bots/bot-1/interrupt"); },
    cancelRun: () => cancelRun("/api/routine-runs/run-1/cancel"),
    stopGroup: (body = {}) => { stopBody = body; return stopGroup("/api/groups/group-1/interrupt"); },
    deleteBot: () => deleteBotFully(bot),
    finishPriorRoom: async () => { finishPriorRoom(); await flush(); },
    sendToRoom: (text: string) => {
      const line = groupLines.take(group.id, bot.id);
      groupLines.track(group.id, Promise.resolve(line.before).then(async () => { await startTurn(bot.id, text); }).finally(line.release));
    },
    finishPreparation: async () => { finishPreparation(); await original; await flush(); },
    settle: async () => { live = false; bot.busy = false; finishRoom?.(); settlePeerUserReplies(bot.threadId); settle({ type: "turn.completed", threadId: bot.threadId }); await flush(); },
    summarized: () => summarized,
  };
}

async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

afterEach(() => { _resetSteerQueue(); _resetPeerUserReplies(); });

it.each(["a waiting line", "its error row"])("goes on when %s cannot be written", async (what) => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const full = () => { throw new Error("disk full"); };
  const noop = () => {};
  const runs: Promise<void>[] = [];
  const roomDrain = vi.fn();
  const handoffs = vi.fn();
  const drain = load("drainQueuedSends", {
    roomReplies: { wake: noop }, ownerPosts: { deliver: noop }, myRoomBotTurns: { drain: roomDrain }, taskResumes: { settled: noop, blocksQueuedSend: () => false },
    drainPeerUserReplies: noop, answerBeforeQueue, joinQueuedAnswer, hasQueuedPrivateSends, startTurn: noop, botHasActiveTurn: () => false, terminalBridgeAccess: null, roomLanes: { free: () => false },
    store: { appendMessage: full }, writeChatError: () => true, isSendCancelled: () => false, markChatLatency: noop,
    startQueuedTurn: async () => { throw new Error("no engine"); },
    continueQueuedDrainIfIdle: (_store: { appendMessage(): void }, _bot: string, next: () => void) => { if (next.name !== "drainQueuedSends") next(); },
    drainWaitingOn: handoffs, commsBus: {}, approvalBus: {}, runDelegatedTurn: noop,
    drainSteeredMessages: (_store: { appendMessage(): void }, run: (...args: unknown[]) => Promise<void>) => {
      if (what === "a waiting line") full();
      runs.push(run("bot-1", "thread-1", "hi", { id: "m1" }, ["m1"]));
    },
  });
  expect(drain).not.toThrow();
  expect(roomDrain).toHaveBeenCalledTimes(1);
  await Promise.all(runs);
  expect(handoffs).toHaveBeenCalledTimes(what === "a waiting line" ? 0 : 1);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("disk full"));
  warn.mockRestore();
});

it.each<[string, (asked: string) => object]>([
  ["a stop", (asked) => ({ turnLineId: asked })],
  ["a limit", (asked) => ({ limitWaitId: "wait-1", userMessageId: asked })],
])("what goes on after %s finds the last line that joined it without a read of the whole chat", (_cut, opts) => {
  const fresh = () => new Store(() => ({ instanceId: "claude", model: "m" }));
  const { threadId } = fresh().createBot({}, { seedMessages: false });
  applySyncedRows(threadId, Array.from({ length: 3_000 }, (_, i): Message => ({ id: `m${i}`, at: i + 1, role: "bot", kind: "text", text: "ok", parentId: i ? `m${i - 1}` : null })));
  const writer = fresh();
  const line = (more: Partial<Message> = {}) => writer.appendMessage(threadId, { role: "user", kind: "text", text: "go on", ...more });
  const asked = line();
  const joined = line({ steered: true });
  line();
  line({ steered: true });
  const call = source.match(/resumedLine\(threadId, opts[^,]+/)![0];
  const find = (store: Store) => evalSlice<string>({ resumedLine: load("resumedLine", { store, wasTyped, pathSince }), threadId, opts: opts(asked.id) }, `return ${call};`, "resumed line deps in server/task-resume.test.ts");
  const cold = fresh();
  const count = countRows();
  const found = find(cold);
  vi.restoreAllMocks();
  expect(found).toBe(joined.id);
  expect(count.rows).toBeLessThan(50);
  writer.branchMessage(threadId, asked.id, "go another way");
  expect(find(fresh())).toBe(asked.id);
});

describe("task resume during cancelled preparation", () => {
  it.each([false, true])("Stop cancels an unanswered user message in a peer turn (routine: %s)", async (routine) => {
    const f = rig({ live: true, routine });
    const end = watchPeerTurn(f.bot.threadId);
    try {
      const input = beginPeerUserReply(f.bot.id, f.bot.threadId, "User question")!;
      input.accept({ id: "user-1", at: 0, role: "user", kind: "text", text: "User question" });
      await f.stop();
      await f.settle();
      expect(f.starts).toEqual([]);
    } finally { end(); }
  });

  it("holds Resume until the stopped preparation releases its claim and keeps its summary", async () => {
    const f = rig({ preparing: true });
    await f.stop();
    await expect(f.resume()).resolves.toEqual({ status: 202, body: { ok: true, pending: true } });
    expect(f.starts).toEqual([]);
    await f.finishPreparation();
    expect(f.summarized()).toBe(true);
    expect(f.starts).toEqual(["resume"]);
    await f.settle();
    expect(f.starts).toEqual(["resume"]);
  });

  it("Stop clears a held resume before the cancelled preparation settles", async () => {
    const f = rig({ preparing: true });
    await f.stop();
    expect((await f.resume()).body.pending).toBe(true);
    await f.stop();
    await f.finishPreparation();
    await f.settle();
    expect(f.starts).toEqual([]);
    expect(f.frames).toContainEqual({ kind: "task.resume", botId: f.bot.id, threadId: f.bot.threadId, error: null });
  });

  it("one Stop cancels a routine turn still preparing", async () => {
    const f = rig({ preparing: true, routine: true });
    await f.stop();
    await f.finishPreparation();
    expect(f.starts).toEqual([]);
    expect(f.routineRun.status).toBe("cancelled");
  });

  it("calendar Cancel stops a routine turn still preparing", async () => {
    const f = rig({ preparing: true, routine: true });
    await f.cancelRun();
    await f.finishPreparation();
    expect(f.starts).toEqual([]);
    expect(f.routineRun.status).toBe("cancelled");
  });

  it("tells every client of a resumed turn before its start is over", async () => {
    const f = rig();
    await f.resume();
    expect(f.frames.map(({ kind }) => kind).slice(0, 2)).toEqual(["bot", "bot"]);
    expect(f.frames.at(-1)).toMatchObject({ kind: "task.resume", error: null });
  });

  it("coalesces double clicks to one resumed turn", async () => {
    const f = rig({ preparing: true });
    await f.stop();
    const replies = await Promise.all([f.resume(), f.resume()]);
    expect(replies.map((reply: { body: { pending: boolean } }) => reply.body.pending)).toEqual([true, true]);
    await f.finishPreparation();
    await f.settle();
    expect(f.starts).toEqual(["resume"]);
  });

  it.each([true, false])("runs Resume and a queued send in arrival order, resume first: %s", async (resumeFirst) => {
    const f = rig({ preparing: true });
    await f.stop();
    if (!resumeFirst) queueSteeredMessage(f.bot.id, f.bot.threadId, "queued send");
    expect((await f.resume()).body.pending).toBe(true);
    if (resumeFirst) queueSteeredMessage(f.bot.id, f.bot.threadId, "queued send");
    await f.finishPreparation();
    expect(f.starts).toEqual([resumeFirst ? "resume" : "queued send"]);
    await f.settle();
    expect(f.starts).toEqual(resumeFirst ? ["resume", "queued send"] : ["queued send", "resume"]);
  });

  it("drains after turn.completed when the driver still owns a stopped turn", async () => {
    const f = rig({ live: true });
    expect((await f.resume()).body.pending).toBe(true);
    expect(f.starts).toEqual([]);
    await f.settle();
    await f.settle();
    expect(f.starts).toEqual(["resume"]);
  });

  it("holds a BOT_BUSY rejection and reports real deferred errors", async () => {
    const f = rig({ rejectBusy: true });
    expect((await f.resume()).body.pending).toBe(true);
    await f.settle();
    expect(f.starts).toEqual(["resume"]);
    const failure = rig({ live: true, error: new Error("model unavailable") });
    expect((await failure.resume()).body.pending).toBe(true);
    await failure.settle();
    expect(failure.frames).toContainEqual({ kind: "task.resume", botId: failure.bot.id, threadId: failure.bot.threadId, error: "model unavailable" });
  });

  it("tells every client which queued send a cancel dropped", async () => {
    const f = rig({ live: true });
    const queued = queueSteeredMessage(f.bot.id, f.bot.threadId, "from phone", { sendId: "send_1234567890123456" });
    const frames: unknown[] = [];
    const cancel = botChatRoute("deleteQueued", {
      store: { bot: () => f.bot, messagesFor: () => f.messages, withdrawOwedTurn: () => {} }, cancelSteeredMessage, broadcast: (frame: unknown) => frames.push(frame),
      json: (_res: unknown, status: number, body: unknown) => ({ status, body }),
    });
    const send = { threadId: f.bot.threadId, queueId: queued.id, sendId: "send_1234567890123456", text: "from phone" };
    expect(await cancel({}, ["", f.bot.id, send.sendId])).toMatchObject({ status: 200, body: { cancelled: true, send } });
    expect(await cancel({}, ["", f.bot.id, "send_not_yet_posted"])).toMatchObject({ status: 200, body: { cancelled: true, send: undefined } });
    expect(frames).toEqual([{
      kind: "queue.cancelled", botId: f.bot.id,
      sends: [send],
    }]);
  });

  it("tells every client which queued sends Stop handed back", async () => {
    const f = rig({ live: true });
    const queued = queueSteeredMessage(f.bot.id, f.bot.threadId, "from phone");
    const stopped = await f.stop();
    expect(stopped.body.returned).toHaveLength(1);
    expect(f.frames).toContainEqual({ kind: "queue.cancelled", botId: f.bot.id, sends: stopped.body.returned });
    expect(stopped.body.returned[0]).toMatchObject({ threadId: f.bot.threadId, queueId: queued.id });
  });

  it("does not let a cancelled earlier send hold Resume behind a later send", async () => {
    const f = rig({ preparing: true });
    await f.stop();
    const earlier = queueSteeredMessage(f.bot.id, f.bot.threadId, "cancel me");
    expect((await f.resume()).body.pending).toBe(true);
    queueSteeredMessage(f.bot.id, f.bot.threadId, "later send");
    cancelSteeredMessage(f.bot.id, earlier.id);
    await f.finishPreparation();
    expect(f.starts).toEqual(["resume"]);
    await f.settle();
    expect(f.starts).toEqual(["resume", "later send"]);
  });

  it("stops preparation before the window knows the turn key", async () => {
    const f = rig({ preparing: true });
    await f.stop({ threadId: f.bot.threadId, dispatchKey: null });
    await f.finishPreparation();
    expect(f.starts).toEqual([]);
  });

  it("ignores a Stop for an earlier turn in the same chat", async () => {
    const f = rig({ preparing: true });
    const result = await f.stop({ threadId: f.bot.threadId, dispatchKey: "previous" });
    expect(result.body).toMatchObject({ stopped: false, returned: [] });
    await f.finishPreparation();
    expect(f.starts).toContain("original");
  });

  it("keeps the held resume's reply and completion after preparation bails", async () => {
    const f = rig({ preparing: true });
    await f.stop();
    expect((await f.resume()).body.pending).toBe(true);
    await f.finishPreparation();
    expect(f.starts).toEqual(["resume"]);
    expect(f.interrupts.stale(f.bot.threadId, "turn-1")).toBe(false);
    expect(recovery.turnCompletionDisposition({ eventTurnId: "turn-1", interruptedTurnIds: f.interrupts.interruptedTurnIds, interruptedAt: 1, dispatchedAt: 2 }).interrupted).toBe(false);
  });
});

describe("held room task resume", () => {
  it("waits for a cancelled room operation and stays ahead of the next room send", async () => {
    const f = rig({ room: true, preparing: true, priorRoom: true });
    await f.stop();
    expect((await f.resume()).body.pending).toBe(true);
    f.sendToRoom("later room send");
    await f.finishPreparation();
    expect(f.starts).toEqual([]);
    await f.finishPriorRoom();
    expect(f.starts).toEqual(["resume"]);
    await f.settle();
    expect(f.starts).toEqual(["resume", "later room send"]);
  });

  it("keeps an earlier room operation ahead of Resume and coalesces clicks", async () => {
    const f = rig({ room: true, priorRoom: true });
    f.sendToRoom("earlier room send");
    expect((await f.resume()).body.pending).toBe(true);
    expect((await f.resume()).body.pending).toBe(true);
    await f.finishPriorRoom();
    expect(f.starts).toEqual(["earlier room send"]);
    await f.settle();
    expect(f.starts).toEqual(["earlier room send", "resume"]);
    await f.settle();
    expect(f.starts).toEqual(["earlier room send", "resume"]);
  });

  it("stops a room before the window knows the turn key", async () => {
    const f = rig({ room: true, live: true });
    expect((await f.resume()).body.pending).toBe(true);
    await f.stopGroup({ threadId: f.bot.threadId, dispatchKey: null });
    await f.settle();
    expect(f.starts).toEqual([]);
  });

  it.each(["current", "earlier"])("uses the send before the window knows its room key (%s)", async id => {
    const f = rig({ room: true, live: true });
    expect((await f.resume()).body.pending).toBe(true);
    const sendId = "group-send-0000001";
    f.messages.push({ id, role: "user", kind: "text", text: "next", at: 1, sendId });
    await f.stopGroup({ threadId: f.bot.threadId, dispatchKey: "previous", sendId });
    await f.settle();
    expect(f.starts).toEqual(id === "current" ? [] : ["resume"]);
  });

  it("leaves a later room operation alone on a delayed Stop", async () => {
    const f = rig({ room: true, live: true });
    expect((await f.resume()).body.pending).toBe(true);
    expect((await f.stopGroup({ threadId: f.bot.threadId, dispatchKey: "previous" })).body.stopped).toBe(false);
    await f.settle();
    expect(f.starts).toEqual(["resume"]);
  });

  it("room Stop clears a held resume and releases its queue reservation", async () => {
    const f = rig({ room: true, live: true });
    expect((await f.resume()).body.pending).toBe(true);
    await f.stopGroup();
    await f.settle();
    f.sendToRoom("after Stop");
    await flush();
    expect(f.starts).toEqual(["after Stop"]);
  });

  it("bot delete releases a held resume's queue reservation", async () => {
    const f = rig({ room: true, live: true });
    expect((await f.resume()).body.pending).toBe(true);
    await f.deleteBot();
    f.sendToRoom("after delete");
    await flush();
    expect(f.starts).toEqual(["after delete"]);
  });
});

describe("interrupt ownership", () => {
  function roomTurnStarted(f: ReturnType<typeof interruptRig>, threadId: string, turnId: string, replaced = false) {
    const room = parsed.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "runClaimedGroupMemberTurn")!;
    let binding!: ts.ArrowFunction;
    function visit(node: ts.Node) {
      if (ts.isArrowFunction(node) && node.body.getText(parsed).includes("bindInterruptedTurn")) binding = node;
      node.forEachChild(visit);
    }
    visit(room);
    const javascript = ts.transpileModule(`const roomThreadId = threadId, slot = threadId, instance = { driverKind: "claudeAgent" }, markDelivered = () => {}, member = undefined; const bind = ${binding.getText(parsed)};`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
    new Function("bindInterruptedTurn", "threadId", "bot", "epoch", "currentTurnEpoch", "isCancelled", "liveTurnIdByThread", "settledTurnIdByThread", "reply", "markMailRead", "store", "roomMail", "accountNote", "releaseStarting", "boardTurnStarted", "turnKey", "askPrs", "closes", "stampShownAsks", "sentContext", `${javascript}\nreturn bind;`)(
      f.bind, threadId, { id: "bot-1" }, 0, () => (replaced ? 1 : 0), () => replaced, f.liveTurnIdByThread, f.settledTurnIdByThread, { claim: () => {} }, () => {}, {}, [], { commit: () => {} }, () => {}, () => {}, "bot-1", { closing: () => {} }, { ids: [] }, () => {}, "",
    )({ turnId });
  }

  it("keeps a room turn that was over before its start returned from making the next turn stale", () => {
    const f = interruptRig();
    f.settledTurnIdByThread.set("room-1", "quick-turn");
    roomTurnStarted(f, "room-1", "quick-turn");
    expect(f.stale("room-1", "next-turn")).toBe(false);
    roomTurnStarted(f, "room-1", "next-turn");
    expect(f.liveTurnIdByThread.get("room-1")).toBe("next-turn");
  });

  it("keeps a newer room turn live when the stopped dispatch returns its id late", () => {
    const threadId = "room-1";
    const f = interruptRig();
    f.started(threadId, "bot-1", 0);
    f.mark(threadId, "bot-1", 0);
    f.liveTurnIdByThread.set(threadId, "new-turn");
    roomTurnStarted(f, threadId, "stopped-turn", true);
    expect(f.liveTurnIdByThread.get(threadId)).toBe("new-turn");
    expect(f.stale(threadId, "new-turn")).toBe(false);
    expect(f.interruptedTurnIds.has("stopped-turn")).toBe(true);
  });

  it.each(["thread-1", "room-1"])("does not mark the next turn after Stop during preparation on %s", (threadId) => {
    const f = interruptRig();
    f.mark(threadId, "bot-1", 0);
    f.started(threadId, "bot-1", 1);
    f.bind(threadId, "next-turn", "bot-1", 1);
    expect(f.stale(threadId, "next-turn")).toBe(false);
    expect(recovery.turnCompletionDisposition({ eventTurnId: "next-turn", interruptedTurnIds: f.interruptedTurnIds, interruptedAt: 1, dispatchedAt: 2 }).interrupted).toBe(false);
  });

  it.each(["thread-1", "room-1"])("binds Stop to its dispatched epoch when a newer turn id arrives first on %s", (threadId) => {
    const f = interruptRig();
    f.started(threadId, "bot-1", 0);
    f.mark(threadId, "bot-1", 0);
    f.started(threadId, "bot-1", 1);
    f.bind(threadId, "new-turn", "bot-1", 1);
    expect(f.stale(threadId, "new-turn")).toBe(false);
    f.bind(threadId, "stopped-turn", "bot-1", 0);
    expect(f.stale(threadId, "stopped-turn")).toBe(true);
    expect(f.interruptedTurnIds.has("stopped-turn")).toBe(true);
  });
});

function routineOption(name: string, deps: Record<string, unknown>) {
  let found: ts.PropertyAssignment | undefined;
  function visit(node: ts.Node) {
    if (ts.isNewExpression(node) && node.expression.getText(parsed) === "RoutineManager") {
      const options = node.arguments?.[0];
      if (options && ts.isObjectLiteralExpression(options)) {
        found = options.properties.find((property): property is ts.PropertyAssignment =>
          ts.isPropertyAssignment(property) && property.name.getText(parsed) === name);
      }
    }
    if (!found) node.forEachChild(visit);
  }
  visit(parsed);
  const javascript = ts.transpileModule(`const option = ${found!.initializer.getText(parsed)};`, {
    compilerOptions: { target: ts.ScriptTarget.ESNext },
  }).outputText;
  return evalSlice<any>(deps, `${javascript}\nreturn option;`, `routineOption("${name}") deps in server/task-resume.test.ts`);
}

describe("routine cancel", () => {
  it("does not interrupt or release a replacement turn in the same chat", async () => {
    const running = new Map([["thread", "first"]]);
    const interruptTurn = vi.fn(async () => { running.set("thread", "next"); });
    const release = vi.fn();
    const close = vi.fn();
    const cancel = load("interruptRoutineTurn", {
      store: { bot: () => ({ activeThreadId: "thread" }) }, roomReplies: { slot: (threadId: string) => threadId },
      runningTurnIdByThread: running, turnStartClaims: new Map(), turnDispatchedAt: new Map(),
      bumpTurnEpoch: () => 1, currentTurnEpoch: () => 1, markThreadInterrupted: vi.fn(), releaseInterruptedBot: release,
      botAccounts: { instance: () => ({ adapter: { interruptTurn } }) }, closeOpenApprovals: close,
    });
    await cancel("bot", "thread", "maus", "first");
    await cancel("bot", "thread", "maus", "first");
    expect(interruptTurn).toHaveBeenCalledExactlyOnceWith("thread", "first");
    expect(release).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it("closes the provider cards a cancelled routine left open", async () => {
    const closed: string[] = [];
    const registry = { get: () => ({ adapter: { interruptTurn: async () => { throw new Error("no session"); } } }) };
    const interruptTurn = load("interruptRoutineTurn", {
      store: { bot: () => ({ activeThreadId: "thread-1" }) }, roomReplies: { slot: (threadId: string) => threadId },
      runningTurnIdByThread: new Map(), turnStartClaims: new Map(), turnDispatchedAt: new Map(),
      bumpTurnEpoch: () => 1, currentTurnEpoch: () => 1, markThreadInterrupted: vi.fn(), releaseInterruptedBot: vi.fn(),
      registry, botAccounts: { instance: registry.get },
      closeOpenApprovals: (threadId: string) => closed.push(threadId),
    });
    await interruptTurn("bot-1", "thread-1", "maus");
    expect(closed).toEqual(["thread-1"]);
  });

  it("lets a cancelled room routine abort its preparation", async () => {
    const cancelled = new Set<string>();
    let isCancelled: (() => boolean) | undefined;
    const startChatTurn = routineOption("startChatTurn", {
      rootForStart,
      beginGroupTurnOperation: () => ({ cancelled: false }), finishGroupTurnOperation: () => {},
      routineSourceOwner: () => ({ bot: { id: "bot-1" }, group: { id: "group-1" }, threadId: "room-1" }),
      groupBotWorking: () => false, groupLines: { free: () => true }, clearUnattended: () => {},
      busyRejection: (message: string) => new Error(message),
      routineTriggerIsUnattended: () => false,
      markUnattended: () => {}, ownerRun: () => false,
      runGroupMemberTurn: async (...args: unknown[]) => {
        isCancelled = args[7] as typeof isCancelled;
        return true;
      },
      routines: { checkCancelled: (id: string) => cancelled.has(id) },
    });
    await startChatTurn({ id: "run-1", triggerSource: "schedule" }, "[Routine] Standup", () => {});
    expect(isCancelled?.()).toBe(false);
    cancelled.add("run-1");
    expect(isCancelled?.()).toBe(true);
  });
});
