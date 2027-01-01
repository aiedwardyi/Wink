import type { IncomingMessage, ServerResponse } from "node:http";

import { credentialCardTarget, credentialIsConfigured, credentialResumeOutcome } from "../shared/credential-request.ts";
import { typedPick } from "../shared/app-maker.ts";
import { wasTyped, type CallTag } from "../shared/live-call.ts";
import { mentionPlaces, placedMentions } from "../shared/mention-picks.ts";
import { isCompletedTaskRecord } from "../shared/task-resume.ts";
import { canSwitchWhileWorking, runThread, workingThreadId } from "../shared/working-thread.ts";
import { sameModelSelection } from "../shared/model-selection.ts";
import { serverClockCap, serverSendClock } from "./send-clock.ts";
import { chatOptionChoices, offersChoice } from "../shared/chat-options.ts";
import { answersQuestion, askStates, isAskUserCard, questionAnsweredBy, shownAnswer } from "../shared/open-question.ts";
import { askCard, askUserCardPatchSchema, cardIdSchema, cardPrompt, choiceLabel, closedAskNotes, settledAsk } from "./ask-user.ts";
import { coldLoad, coldNewestStamp, sentRow } from "./cold-thread.ts";
import * as composio from "./composio.ts";
import type { AppConfig } from "./config.ts";
import type { ContinuationBus } from "./continuation-turn.ts";
import { newId, type PrepareFocus, type ProviderInstance } from "./contracts.ts";
import type { ProviderRegistry } from "./harness/registry.ts";
import { json, readBody } from "./http-helpers.ts";
import { noteSendLocale } from "./memory-import-offer.ts";
import { answeredBy } from "./last-words.ts";
import { withoutTaker } from "./line-taker.ts";
import { callLinesSinceLastUserTurn, callLinesTaken, parseCallTag } from "./live-call.ts";
import { resolvePeerComms, sendAnswer, type AnswerRequest, type ApprovalBus } from "./peer-approval.ts";
import { plainlyOpen } from "./open-cards.ts";
import { hasPeerWatch } from "./peer-takeover.ts";
import { answering } from "./owed-reply.ts";
import { beginPeerUserReply, cancelPeerUserReplies } from "./peer-user-reply.ts";
import { switchHeld } from "./pending-model.ts";
import type { QueuePressure } from "./queue-pressure.ts";
import { answerQuick, askStopped, cancelQuickAsks, pending, quickAskRecovery, requeueDroppedAsk, requeueDroppedCall, routesAck, routesQuick, takeLine, trackQuickAsk, type QuickAsk, type QuickDeps, type QuickGate } from "./quick-ask.ts";
import { rideAlong } from "./reaction-note.ts";
import { composeUserTurnPrompt, promptWithReply, userTurnReactionKeys } from "./replies.ts";
import type { RoutineManager } from "./routines.ts";
import { ANSWER_NOW, steersSend } from "./send-deliver.ts";
import { acceptedSendMatch, keptPasted, KeyedTurns, parsePasted, parseSendId, sendFingerprint, type KeyedTurn, type SendSequencer } from "./send-idempotency.ts";
import { createCardAnswers, type CardClaims } from "./live-sync/card-claims.ts";
import { onceStored, sendPostReceipt, type StartedTurn } from "./send-receipt.ts";
import { beginSteer, bindQueuedInterrupt, cancelQueuedSends, cancelSteeredMessage, clearSendRunning, editQueuedSends, hasQueuedSwitch, hasWaitedLine, holdQueuedSends, isSendCancelled, joinRunning, queuedCardAnswer, queuedSteeredMessage, queueMark, queueSteeredMessage, retryAccountFor, rewordQueuedSend, runningLine, sendPlace, takenSteer, waitingSends, withQueuedSend, type RetryAccount, type SendPromotion } from "./steer-queue.ts";
import { isStartLine, startOrder, startQuestion } from "./start-lines.ts";
import { doneSteps } from "./stopped-reply.ts";
import type { BotRecord, Message, Store, TaskRecord } from "./store.ts";
import { turnRegistry } from "./turn-registry.ts";
import { syncHold } from "./sync-hold.ts";
import { isRecoveryFlushReason, shouldStampRecoveryDismiss, type RecoveryFlushReason, type TaskResumeScheduler } from "./task-recovery-flush.ts";
import { stampTaskResumePacket } from "./task-state-fold.ts";
import { cutOffBots } from "./task-cut-off.ts";
import type { TaskResumePacket } from "./task-state.ts";
import type { createThreadSyncV2Gate } from "./thread-sync-v2-gate.ts";
import { TASK_RESUME_PROMPT } from "./turn-context.ts";
import { layUniverse } from "./universe.ts";
import { isSpokenRequest } from "./voice-outcome.ts";
import { ensureWorkspace, supportsWorkspaceFiles } from "./workspace.ts";

// A stopped thread stays held through the driver's cancel grace (ACP and MSP: 5 s), and an edit inside it is refused.
const STOP_RELEASE_MS = 6_000;

type BotPage = (bot: BotRecord) => Record<string, unknown> | Promise<Record<string, unknown>>;
type Launch = Pick<PrepareFocus, "fresh" | "resume"> | null;

type BotChatRouteDeps = {
  cardClaims?: CardClaims;
  cancelUsageWait?: (botId: string, waitId?: string, preserveTurn?: boolean) => void;
  cfg: AppConfig;
  threadSyncGate: ReturnType<typeof createThreadSyncV2Gate>;
  registry: ProviderRegistry;
  continuations?: Pick<ContinuationBus, "hasDiverted" | "stopDiverted">;
  liveDivertedThread?: (botId: string) => string | undefined;
  instanceForBot?: (bot: BotRecord, threadId?: string) => ProviderInstance | null;
  prepareLaunch?: (bot: BotRecord, instance: ProviderInstance) => Launch | Promise<Launch>;
  afterStartup?: () => Promise<void>;
  /** The start's wait for this bot's own engine; nothing once every engine is ready. */
  engineReady?: (bot: BotRecord) => Promise<unknown> | undefined;
  store: Store;
  clientMessage: (message: Message) => Message;
  sendSequencer: SendSequencer;
  ensureChatLatency: (input: { sendId?: string; threadId: string; userMessageId?: string; turnId?: string }) => void;
  markChatLatency: (input: { sendId?: string; threadId: string; userMessageId?: string; turnId?: string }, stage: "post.received" | "queue.decided" | "post.receipt", ids?: { queueId?: string; turnId?: string; assistantMessageId?: string }) => void;
  wireTask: (task: TaskRecord) => Record<string, unknown>;
  wireBot: (bot: BotRecord) => Record<string, unknown>;
  pullSyncedThread: (threadId: string) => void | Promise<void>;
  noteTalked: (botId: string) => void;
  broadcast: (payload: Record<string, unknown>) => void;
  answerRequest: AnswerRequest;
  closeOpenApprovals: (threadId: string) => void;
  requestBehavior: (value: unknown) => "allow" | "deny" | "answer" | null;
  taskPacketForWrite: (threadId: string) => TaskResumePacket | null;
  persistTaskPacket: (packet: TaskResumePacket) => TaskResumePacket | null;
  paneNoteTurnThreads: Set<string>;
  /** A send during one of these turns waits for its own: this one only reads. */
  reportTurnThreads?: ReadonlySet<string>;
  bumpTurnEpoch: (botId: string) => number;
  dispatchedAt: (threadId: string) => number | undefined;
  onSendNow?: (botId: string, threadId: string, sendId: string) => void;
  callSaid?: (bot: BotRecord, threadId: string, said: unknown) => boolean;
  spokenJoined?: (threadId: string, sendId: string | undefined, read: boolean) => void;
  onStop?: (botId: string, threadId: string) => void;
  /** A saved send still gets its turn ready; Stop ends that at once. */
  preparing?: (botId: string) => boolean;
  dispatchKey?: (threadId: string) => string | undefined;
  markThreadInterrupted: (threadId: string, botId: string, epoch: number) => void;
  flushInterruptedTask: (threadId: string, botId: string, reason: RecoveryFlushReason) => TaskResumePacket | null;
  releaseInterruptedBot: (botId: string, threadId: string) => void;
  clearUnattended: (botId: string, threadId: string) => void;
  routines: RoutineManager;
  busyResumeThreads: Set<string>;
  resumePaneWakes: (botId: string) => void;
  personJoined?: (botId: string, threadId: string) => void;
  drainQueuedSends: () => void;
  turnStartClaims: Map<string, string | undefined>;
  botHasActiveTurn: (botId: string, threadId?: string) => boolean;
  taskResumes: TaskResumeScheduler;
  startTurn: (botId: string, text: string, opts?: { botCaller?: boolean; retryAccount?: RetryAccount; queuedModel?: BotRecord["modelSelection"]; threadId?: string; userMessage?: Message; replyTo?: Message; sendId?: string; pasted?: Message["pasted"]; peerPicks?: Message["peerPicks"]; call?: CallTag; answersCard?: string; actedAt?: number; sendSeq?: number; sentAfterId?: string | null; waited?: boolean; ownerOrder?: number; owed?: boolean; onStored?: (message: Message) => void }) => Promise<StartedTurn>;
  resolveAndSendRoutine: (res: ServerResponse, args: { botId: string; botName?: string; threadId: string; requestId: string; behavior: string }) => boolean;
  approvalBus: ApprovalBus;
  startGroupCardContinuation: (groupId: string, threadId: string, botId: string, prompt: string, lineId?: string) => void;
  startOwedGroupRounds: (groupId: string, threadId: string, ...lineIds: string[]) => void;
  settleGroupRecovery: (groupId: string, threadId: string) => void;
  resolveReplyTarget: (threadId: string, value: unknown) => Message | undefined;
  connectorMessage: (botId: string, threadId: string, messageId: string) => Message | null;
  maybeResumeConnectors: (botId: string, threadId: string, resumeKey: string) => boolean;
  secretMessage: (botId: string, threadId: string, messageId: string) => Message | null;
  resumeSecretCard: (botId: string, threadId: string, messageId: string, outcome: "provided" | "dismissed") => void;
  quick?: QuickRouting;
  queuePressure?: Pick<QueuePressure, "note">;
  botCaller?: (req: IncomingMessage) => boolean;
  nextOwnerOrder?: () => number;
  /** The app is closing: engines drop what their cut-off turns had not read yet. */
  quitting?: () => boolean;
  onOwnerMessage?: (input: { botId: string; threadId: string; text: string; order: number; messageId?: string; queueId?: string; steered?: boolean }) => void;
};

type QuickRouting = { ask: QuickAsk; accountReady: (bot: BotRecord, threadId: string) => boolean; usage?: QuickDeps["usage"] };

// Each save creates a new selection object. Applying a pending pick moves
// that same object onto the bot. A plain Stop revokes that pick even if
// the switch interrupt is still in transit or waiting on the driver.
interface StopGeneration {
  order: number;
  selection: BotRecord["modelSelection"] | null;
  threadId: string;
  /** The chat it stopped, which need not be the open one. */
  stopped?: string;
  settled: boolean;
}
const latestStop = new WeakMap<BotRecord | TaskRecord, StopGeneration>();

function beginStop(bot: BotRecord, stopped: string, switching: boolean, selection: StopGeneration["selection"] = bot.pendingModelSelection ?? bot.modelSelection): StopGeneration | undefined {
  const prior = latestStop.get(bot);
  if (switching && prior?.selection === selection) return;
  const stop = { selection, threadId: bot.threadId, stopped, settled: false, order: (prior?.order ?? 0) + 1 };
  latestStop.set(bot, stop);
  const task = bot.tasks?.find(task => task.threadId === stopped);
  if (task) latestStop.set(task, stop);
  return stop;
}

/** The open version from `id` on, newest first; undefined when that row is on another version. */
export function pathSince(store: Pick<Store, "findLastOnPath">, threadId: string, id: string): Message[] | undefined {
  const rows: Message[] = [];
  const found = store.findLastOnPath(threadId, (row) => {
    rows.push(row);
    return row.id === id;
  });
  return found && rows;
}

function sendReceipt(threadId: string, message: Message) {
  const canonical = { ok: true as const, threadId, message: { ...withoutTaker(message), steerRead: message.steerRead } };
  return message.steered ? { ...canonical, steered: true as const }
    : message.quick ? { ...canonical, quick: true as const } : canonical;
}

/** Whether a line says something only under one of the rows above it: an answer to a card, or a choice one of them offers, also once that has an answer. A quote travels with its line. */
function answersOneOf(above: readonly Message[], { id, text = "", answersCard, replyToId }: Partial<Message>): boolean {
  if (answersCard) return above.some((row) => row.id === answersCard);
  const offers = ({ role, text: said, card }: Message) => card?.options?.includes(text.trim()) || (role === "bot" && offersChoice(said, text));
  // chat sync saves "" on a line no card waited for, and did not look for a list
  return above.some((row) => (id && row.card?.answeredBy === id) || (!replyToId && offers(row))) || Boolean(answersCard !== "" && questionAnsweredBy(above, text));
}

function waitingAnswers(gone: readonly Message[], waiting: readonly Message[]): Set<string> {
  const answers = new Set<string>();
  if (!waiting.length) return answers;
  const queued = new Set(waiting.map(line => line.id));
  const named = new Set(waiting.flatMap(line => line.answersCard || []));
  const choices = new Set<string>();
  const questions: Message[] = [];
  for (const row of gone) {
    if (row.queueId && queued.has(row.queueId)) continue;
    named.delete(row.id);
    if (row.card?.answeredBy) answers.add(row.card.answeredBy);
    for (const choice of row.card?.options ?? []) choices.add(choice);
    if (row.role === "bot") {
      const text = row.text;
      if (text?.includes("\n")) for (const choice of chatOptionChoices(text) ?? []) choices.add(choice);
    }
    if (isAskUserCard(row) || (questions.length && answersQuestion(row))) questions.push(row);
  }
  for (const line of waiting) {
    if (line.answersCard ? !named.has(line.answersCard) : !line.replyToId && choices.has(line.text?.trim() ?? "")) answers.add(line.id);
    named.delete(line.id);
  }
  // Replay in queue order so a free-text question takes only its first answer.
  if (questions.length) {
    for (const state of askStates([...questions, ...waiting]).values()) {
      if (state.state === "answered" && state.by && queued.has(state.by.id)) answers.add(state.by.id);
    }
  }
  return answers;
}

export function createBotChatRoutes(deps: BotChatRouteDeps) {
  const instanceForBot = deps.instanceForBot ?? ((bot: BotRecord) => deps.registry.get(bot.modelSelection.instanceId));
  const cardAnswers = createCardAnswers(deps.cardClaims);
  const preflights = new WeakSet<Message>();
  const landing = new Set<string>();
  const posts = new KeyedTurns();
  /** A send reads the whole chat and its path, so one not in memory loads and is walked beside the engine, not after the send. */
  const loadChat = (threadId: string) => {
    const started = deps.afterStartup?.();
    void Promise.resolve(started).then(() => store.loaded(threadId) ? undefined : coldLoad(store, threadId))
      .then(() => { if (store.loaded(threadId)) store.activePath(threadId); });
    return started;
  };
  const prewarmBot = (bot: BotRecord, instance: ProviderInstance) => {
    const { threadId } = bot;
    const selection = { ...bot.modelSelection };
    const { model, effort } = selection;
    const launch = deps.prepareLaunch?.(bot, instance);
    const started = loadChat(threadId);
    const prepare = async () => {
      const ready = await launch;
      // A stored session waits out the after-paint jobs, so its spawn never lands on paint or the first keystroke.
      if (ready?.resume && started) await started;
      if (store.bot(bot.id) !== bot || bot.threadId !== threadId || !sameModelSelection(bot.modelSelection, selection)) return;
      await instance.prepare?.(undefined, { threadId, model, effort, approval: bot.autoApprove ? "auto" : "ask", ...ready });
    };
    void prepare().catch(() => {});
  };
  const {
    cfg,
    threadSyncGate,
    store,
    clientMessage,
    sendSequencer,
    ensureChatLatency,
    markChatLatency,
    wireTask,
    wireBot,
    pullSyncedThread,
    noteTalked,
    broadcast,
    answerRequest,
    closeOpenApprovals,
    requestBehavior,
    taskPacketForWrite = (threadId: string) => store.taskPacket(threadId),
    persistTaskPacket,
    paneNoteTurnThreads,
    bumpTurnEpoch,
    markThreadInterrupted,
    flushInterruptedTask,
    releaseInterruptedBot,
    clearUnattended,
    routines,
    busyResumeThreads,
    resumePaneWakes,
    personJoined,
    drainQueuedSends,
    turnStartClaims,
    botHasActiveTurn,
    taskResumes,
    startTurn,
    resolveAndSendRoutine,
    approvalBus,
    startGroupCardContinuation,
    startOwedGroupRounds,
    settleGroupRecovery,
    resolveReplyTarget,
    connectorMessage,
    maybeResumeConnectors,
    secretMessage,
    resumeSecretCard,
    cancelUsageWait,
    quick,
    queuePressure,
    nextOwnerOrder,
    onOwnerMessage,
  } = deps;
  const workingTask = (bot: BotRecord) => workingThreadId({
    busy: Boolean(bot.busy),
    viewedThreadId: bot.threadId,
    liveRoutineThreadId: runThread(routines!.activeRunForBot(bot.id) ?? {}),
  }) ?? deps.liveDivertedThread?.(bot.id) ?? null;
  const threadReleased = async (bot: BotRecord, stop: StopGeneration) => {
    const deadline = Date.now() + STOP_RELEASE_MS;
    while (botHasActiveTurn(bot.id, bot.threadId)) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (latestStop.get(bot) !== stop || stop.threadId !== bot.threadId || stop.selection !== bot.modelSelection) return false;
    stop.settled = true;
    return true;
  };
  const stopTarget = (bot: BotRecord) => {
    const routineRun = routines!.activeRunForBot(bot.id);
    const threadId = routineRun ? runThread(routineRun) ?? bot.threadId :
      bot.activeThreadId ?? turnStartClaims.get(bot.id) ?? deps.liveDivertedThread?.(bot.id) ?? bot.threadId;
    return { routineRun, threadId };
  };
  // Stop, and an edit of a sent message: the edit runs on, so its waiting lines stay in line and its wakes stay on.
  const stopReply = async (
    bot: BotRecord,
    threadId: string,
    { routineRun, requireSettled, editing = false }: { routineRun?: { id: string } | null; requireSettled: boolean; editing?: boolean },
  ): Promise<{ stopped?: boolean; returned: ReturnType<typeof cancelQueuedSends> }> => {
    const instance = instanceForBot(bot, threadId);
    const inFlight = Boolean(bot.busy || botHasActiveTurn(bot.id));
    const failures: unknown[] = [];
    const stopPart = (run: () => void) => {
      try { run(); } catch (error) { failures.push(error); }
    };
    if (!routineRun) stopPart(() => cancelUsageWait?.(bot.id));
    const stop = beginStop(bot, threadId, requireSettled && !editing);
    if (!stop) return { stopped: false, returned: [] };
    stopPart(() => taskResumes.forgetThread(threadId));
    stopPart(() => cancelPeerUserReplies(bot.id, threadId));
    let returned: ReturnType<typeof cancelQueuedSends> = [];
    if (!editing) stopPart(() => { returned = cancelQueuedSends(bot.id, threadId, store, error => failures.push(error)); });
    // its engine can still be ending the turn when an edit is saved, which asks no stopped line again
    if (!editing) clearSendRunning(bot.id);
    stopPart(() => deps.onStop?.(bot.id, threadId));
    stopPart(() => cancelQuickAsks(store, bot.id, [threadId]));
    if (returned.length) broadcast({ kind: "queue.cancelled", botId: bot.id, sends: returned });
    if (!editing) stopPart(() => store.patchBot(bot.id, { paneWakePaused: true }));
    const settled = async () => {
      if (failures.length) throw failures[0];
      return requireSettled ? { stopped: inFlight && await threadReleased(bot, stop), returned } : { returned };
    };
    if (routineRun) {
      await routines!.cancelRun(routineRun.id);
      return settled();
    }
    const dispatched = deps.dispatchedAt(threadId);
    const stillStopping = () => latestStop.get(bot) === stop && deps.dispatchedAt(threadId) === dispatched &&
      (!bot.activeThreadId || bot.activeThreadId === threadId);
    const diverted = deps.continuations?.stopDiverted(threadId) ?? [];
    // A wake alone has no foreground dispatch or task packet to interrupt.
    // When both are active, Stop reaches both owners on this thread.
    const foreground = !diverted.length || bot.busy || turnStartClaims.has(bot.id);
    if (inFlight && foreground) {
      const epoch = bumpTurnEpoch(bot.id) - 1;
      markThreadInterrupted(threadId, bot.id, epoch);
      stopPart(() => flushInterruptedTask(threadId, bot.id, "stop"));
    }
    if (diverted.length) {
      const stops = diverted.map(id => deps.registry.get(id)?.adapter.interruptTurn(threadId).catch(() => {}));
      if (foreground && instance && !diverted.includes(instance.instanceId)) {
        stops.push(instance.adapter.interruptTurn(threadId).catch(() => {}));
      }
      await Promise.all(stops);
    } else {
      await instance?.adapter.interruptTurn(threadId).catch(() => {});
    }
    if (!stillStopping()) {
      if (failures.length) throw failures[0];
      return { stopped: false, returned };
    }
    stopPart(() => closeOpenApprovals(threadId));
    if (inFlight && foreground) releaseInterruptedBot(bot.id, threadId);
    return settled();
  };
  const taskFrame = async (bot: BotRecord, page: BotPage) => {
    const { threadId } = bot;
    const frame = await page({ ...bot });
    if (store.bot(bot.id)?.threadId === threadId) broadcast({ kind: "bot", bot: frame });
    return frame;
  };
  // Today's busy send: steer into the live turn, else queue for after it. A quick ask row stands in for the new line.
  const deliverBusy = async (
    bot: BotRecord,
    threadId: string,
    text: string,
    { instance, promotion, replyTo, sendId, pasted, peerPicks, queueId, dispatchKey, after, ask, call, answersCard, actedAt, sendSeq, sentAfterId, waited, covered, ownerOrder, typed = false, human = true, place = sendPlace(queueId), queuedModel = bot.pendingModelSelection ?? bot.modelSelection }: { queuedModel?: BotRecord["modelSelection"]; instance: ProviderInstance | null; promotion?: SendPromotion; replyTo?: Message; sendId?: string; pasted?: Message["pasted"]; peerPicks?: Message["peerPicks"]; queueId?: string; dispatchKey?: string | null; after: boolean; ask?: Message; call?: CallTag; answersCard?: string; actedAt?: number; sendSeq?: number; sentAfterId?: string | null; waited?: boolean; covered?: boolean; ownerOrder?: number; typed?: boolean; human?: boolean; place?: number },
  ) => {
    const task = bot.tasks?.find(task => task.threadId === threadId) ?? bot;
    const stop = latestStop.get(task);
    const stoppedHere = () => {
      const latest = latestStop.get(task);
      return latest !== stop && (latest?.stopped ?? threadId) === threadId;
    };
    const ownsReply = () => !stoppedHere() && !isSendCancelled(sendId) && !isSendCancelled(receipt?.messageId ?? queueId);
    const adapter = instance?.adapter;
    let retryAccount: RetryAccount | undefined;
    let steered = false;
    let dropped = false;
    let recorded: Message | undefined;
    let receipt: ReturnType<typeof beginSteer> | undefined;
    let failed: { error: unknown } | undefined;
    let read = false;
    let peerInput: ReturnType<typeof beginPeerUserReply>;
    // a held switch: the adapter is still the old turn's engine, so this send queues for the chip's model
    const switched = hasQueuedSwitch(bot, threadId, queuedModel, queueId) ||
      (!queueId && !isSpokenRequest({ sendId, call }) && hasWaitedLine(bot.id, threadId, place));
    const input = answersCard ? cardPrompt(store.activePath(threadId), askCard(store.messagesFor(threadId), answersCard), text) : text;
    const interruptOnSend = adapter?.capabilities.interruptOnSend === true;
    const record = () => {
      clearUnattended(bot.id, threadId);
      resumePaneWakes(bot.id);
      if (human) personJoined?.(bot.id, threadId);
      // the user joined this turn, so its finish alerts
      paneNoteTurnThreads.delete(threadId);
      const message = ask
        ? store.patchMessage(threadId, ask.id, { steered: true, steerRead: read || undefined, quick: { state: "handoff" } }) ?? ask
        : store.appendMessage(threadId, {
          role: "user",
          kind: "text",
          text,
          replyToId: replyTo?.id,
          sendId,
          queueId: receipt?.messageId,
          pasted,
          peerPicks,
          steered: true,
          steerRead: read || undefined,
          call,
          answersCard,
          actedAt,
          sendSeq,
          sentAfterId,
          waited,
        });
      recorded = message;
      receipt?.recorded(message);
      joinRunning(bot.id, message.id);
      if (covered || quick) takeLine(store, threadId, bot.id, message);
      const settled = peerInput?.accept(message);
      if (settled) drainQueuedSends();
      cancelUsageWait?.(bot.id, undefined, true);
      if (ownerOrder !== undefined) onOwnerMessage?.({ botId: bot.id, threadId, text, order: ownerOrder, messageId: message.id, steered: true });
      markChatLatency({ sendId, threadId, userMessageId: message.id }, "queue.decided");
      return message;
    };
    const sendNow = !!queueId && !!sendId && !after && (interruptOnSend || !switched) && bot.busy && (bot.activeThreadId ?? bot.threadId) === threadId;
    // Codex acknowledges turn/steer before it reads the line. Keep a promoted
    // send in the durable queue as the sole input for the replacement turn.
    if (!switched && !(sendNow && adapter?.provider === "codex") && (!deps.reportTurnThreads?.has(threadId) || answering(threadId, text)) && steersSend(adapter, bot.busy, after)) {
      const userName = cfg.profile?.name?.trim() || "User";
      const turnOpts = {
        ownTools: adapter.capabilities.ownToolsOnly,
        replyTo,
        userMessage: null,
        messages: store.activePath(threadId),
        userName,
        delivered: store.taskByThread(bot.id, threadId)?.reactionsDelivered,
      };
      // Reactions count only once the model took them in; an engine
      // that cannot tell leaves them to the next turn's prompt.
      const consumable = adapter.capabilities.steerConsumed === true;
      const target = retryAccountFor(instance);
      // a queued send counts itself; a quick ask row still reads as asked here
      const pressure = await queuePressure?.note(bot.id, threadId, queueId ? undefined : { text, at: ask?.at ?? Date.now() }) ?? null;
      if (!ownsReply()) {
        pressure?.settle(false);
        return { ok: true as const, cancelled: true as const, threadId };
      }
      // a model switch held or a task left during that await keeps this line off the old engine
      const latest = store.bot(bot.id);
      const moved = !latest || latest.threadId !== threadId || switchHeld(latest);
      const notes = [
        ...closedAskNotes(turnOpts.messages, input, ask?.id, undefined, [], adapter.capabilities.ownToolsOnly),
        ...callLinesSinceLastUserTurn(store.activePath(threadId), new Set(), store.taskByThread(bot.id, threadId)?.providerSessionBoundId, turnOpts),
      ];
      // a step can have told a mark while this waited
      turnOpts.delivered = store.taskByThread(bot.id, threadId)?.reactionsDelivered;
      const quoting = (line: string) => consumable ? composeUserTurnPrompt(line, turnOpts) : promptWithReply(line, replyTo, turnOpts.userName);
      const beside = turnRegistry.steerNotes(threadId, text, human);
      const prompt = [
        ...notes,
        ...beside.notes,
        ...(covered ? [ANSWER_NOW] : []),
        ...(pressure ? [pressure.text] : []),
        quoting(input),
      ].join("\n\n");
      const queuedPrompt = promptWithReply(input, replyTo, userName);
      if (!moved) {
        try {
          receipt = beginSteer(bot.id, threadId, queueId, {
            text, prompt: queuedPrompt, seq: place, selection: queuedModel, retryAccount: target, read: consumable ? "pending" : undefined,
            rowId: ask?.id, sendId: ask?.sendId ?? sendId, replyToId: replyTo?.id, pasted: pasted ?? ask?.pasted,
            peerPicks: peerPicks ?? ask?.peerPicks, call, answersCard, actedAt, sendSeq, sentAfterId, waited,
          });
        } catch (error) {
          pressure?.settle(false);
          throw error;
        }
      }
      peerInput = beginPeerUserReply(bot.id, threadId, prompt, consumable ? "pending" : "taken");
      const reactions = consumable ? userTurnReactionKeys(turnOpts) : [];
      const arrived = rideAlong(reactions);
      if (!moved) turnRegistry.joins(threadId, { text, pasted: pasted ?? ask?.pasted }, [...notes, ...beside.notes, quoting("")]);
      steered = !moved && await adapter
        .steer(threadId, peerInput?.prompt ?? prompt, (taken, _afterReply, unproven) => {
          arrived();
          recorded ??= receipt?.saved();
          if (deps.quitting?.() && (!taken || (unproven && adapter.provider === "codex"))) return;
          if (taken && ownsReply()) {
            beside.accepted?.();
            read = true;
            receipt?.take(store);
          }
          pressure?.settle(taken);
          callLinesTaken(store, threadId, turnOpts, taken);
          if (!taken && steered && !recorded && ownsReply() && receipt?.requeue(store)) {
            peerInput?.cancel();
            drainQueuedSends();
            return;
          }
          // the note on a covered send promises it a reply, so a late drop requeues it like a call
          const requeues = Boolean(ask || call || covered || answersCard);
          // A dropped line already has a queue owner. Never hand it to the peer as well.
          if (!taken && recorded && (requeues || !peerInput?.split)) {
            peerInput?.cancel();
            if (ask || call || covered || ownsReply()) {
              if (ask) requeueDroppedAsk(store, bot.id, threadId, ask, drainQueuedSends, queuedModel, place, target);
              else requeueDroppedCall(store, bot.id, threadId, recorded, drainQueuedSends, queuedPrompt, queuedModel, place, target);
            }
            receipt?.declined();
            return;
          }
          if (taken) {
            store.addReactionsDelivered(bot.id, threadId, reactions);
            // recorded at the read: the turn can answer and end before steer() resolves
            const owner = store.bot(bot.id);
            if (!recorded && owner && store.taskByThread(bot.id, threadId) && ownsReply() && !(ask && askStopped(ask))) {
              try {
                record();
              } catch (error) {
                failed = { error };
              }
            }
            deps.spokenJoined?.(threadId, sendId, !unproven);
            // what a resumed turn says once it has read a line answers that line
            const turn = turnRegistry.get(turnRegistry.current(threadId)?.turnId ?? "");
            if (recorded && turn?.turnLineId) turn.turnLineId = recorded.id;
          } else {
            dropped = true;
            // until the hand-over ends, Stop finds the line by its receipt
            if (steered || recorded) receipt?.declined();
          }
          if (peerInput?.consumed(taken)) drainQueuedSends();
        }, { fromUser: human || adapter.provider !== "codex", peerTurn: hasPeerWatch(threadId), typed, approval: bot.autoApprove ? "auto" : "ask" })
        .catch(() => false);
      if (failed) throw failed.error;
      if (read) steered = true;
      if (steered && !dropped && ownsReply()) receipt?.accept();
      else receipt?.declined();
      // an engine that cannot tell took the note with the line
      if (!steered || !consumable) {
        if (steered) beside.accepted?.();
        pressure?.settle(steered);
        callLinesTaken(store, threadId, turnOpts, steered);
      }
      // a line the engine already dropped goes once down the idle or queue path
      if (dropped) {
        steered = false;
        retryAccount = target;
        if (promotion) promotion.retryAccount = target;
      }
      if (!steered) {
        arrived();
        peerInput?.cancel();
      }
    }
    // steer() is awaited adapter work. The turn can settle, the task can
    // switch, or the whole bot can be deleted before its acknowledgement
    // arrives. Re-read every ownership invariant before appending even a
    // successful steer; otherwise that late acknowledgement writes a user
    // message into a task the bot no longer owns. A conflict leaves the
    // text in the client's composer/outbox to resend deliberately.
    const current = store.bot(bot.id);
    if (!current) throw Object.assign(new Error("no such bot"), { status: 404 });
    if (!store.taskByThread(bot.id, threadId)) {
      throw Object.assign(new Error("the target task no longer exists"), { status: 409 });
    }
    if (recorded) return { ok: true as const, steered: true as const, threadId, message: recorded };
    // a line the engine took stays with the task whose turn took it
    if (!steered && current.threadId !== threadId) {
      throw Object.assign(new Error("the bot switched tasks before it could receive the message"), {
        status: 409,
      });
    }
    // a Stop during the steer await already handed a Send now back
    if (!ownsReply() || (ask && askStopped(ask))) {
      return { ok: true as const, cancelled: true as const, threadId };
    }
    if (steered) return { ok: true as const, steered: true as const, threadId, message: record() };
    // an edit or rewind during the steer await drops the ask
    if (ask && !pending(store, threadId, ask)) return { ok: true as const, cancelled: true as const, threadId };
    cancelUsageWait?.(bot.id);
    if (!current.busy && !botHasActiveTurn(bot.id, threadId)) {
      // an idle bot takes the ask as an ordinary turn
      const userMessage = (ask && store.patchMessage(threadId, ask.id, { quick: undefined })) || undefined;
      const started = await startTurn(bot.id, text, { ...(!human && { botCaller: true }), threadId, queuedModel, retryAccount, replyTo, sendId, pasted, peerPicks, userMessage, call, answersCard, actedAt, sendSeq, sentAfterId, waited, ...(ownerOrder !== undefined ? { ownerOrder } : {}) });
      return sendPostReceipt(started, threadId);
    }
    const queued = queueId ? { id: queueId, skipped: false } : queueSteeredMessage(current.id, threadId, text, {
      selection: queuedModel, retryAccount,
      interruptDispatch: current.busy && (current.activeThreadId ?? current.threadId) === threadId ? deps.dispatchedAt?.(threadId) ?? null : null,
      replyToId: replyTo?.id,
      sendId,
      pasted,
      peerPicks,
      rowId: ask?.id,
      // a spoken line the running turn did not take keeps a turn of its own
      after: after || takesOneLine(bot, queuedModel, adapter) || isSpokenRequest({ sendId, call }),
      call,
      answersCard,
      actedAt,
      sendSeq,
      sentAfterId,
      waited: after || switched || adapter?.capabilities.queueing !== true,
      // Reply quote only - startTurn wraps reactions when this drains.
      prompt: promptWithReply(input, replyTo, cfg.profile?.name?.trim() || "User"),
    }, store);
    if (queued.skipped) {
      return { ok: true as const, cancelled: true as const, threadId };
    }
    if (ask) store.patchMessage(threadId, ask.id, { quick: { state: "handoff" }, queueId: queued.id });
    if (ownerOrder !== undefined) onOwnerMessage?.({ botId: current.id, threadId, text, order: ownerOrder, ...(ask ? { messageId: ask.id } : {}), queueId: queued.id });
    // An interrupt-only engine can end the old turn without taking the new model's input.
    if (sendNow && current.busy && (current.activeThreadId ?? current.threadId) === threadId && (interruptOnSend || !switchHeld(current))) {
      const matches = dispatchKey === undefined
        ? bindQueuedInterrupt(current.id, threadId, queued.id, deps.dispatchedAt(threadId))
        : dispatchKey === deps.dispatchKey?.(threadId);
      if (matches) {
        deps.onSendNow?.(current.id, threadId, sendId);
        void adapter?.interruptTurn(threadId, undefined, "sendNow").catch(() => {});
      }
    } else if (!interruptOnSend && busyResumeThreads.has(threadId)) void adapter?.interruptTurn(threadId).catch(() => {});
    markChatLatency({ sendId, threadId }, "queue.decided", { queueId: queued.id });
    return { ok: true as const, queued: true as const, queueId: queued.id, threadId, turnModel: queuedModel, actedAt, sentAfterId, waited: interruptOnSend || switched || sendNow || waited };
  };
  /** The engine that will run the line decides, not the one it waits behind. */
  const takesOneLine = (bot: BotRecord, model: BotRecord["modelSelection"], running: ProviderInstance["adapter"] | undefined) =>
    (model.instanceId === bot.modelSelection.instanceId ? running : deps.registry?.get(model.instanceId)?.adapter)?.capabilities.interruptOnSend === true;
  const startQuick = (quick: QuickRouting, botId: string, threadId: string, ask: Message) => {
    const bot = store.bot(botId);
    const selection = bot?.pendingModelSelection ?? bot?.modelSelection;
    const place = sendPlace();
    const settle = trackQuickAsk(botId, threadId, ask.id, selection);
    void answerQuick({
      store, instance: instanceForBot, ask: quick.ask, userName: cfg.profile?.name?.trim() || "User", usage: quick.usage, selection,
      handoff: async (row) => {
        const current = store.bot(botId);
        if (current?.threadId !== threadId) throw new Error("the bot switched tasks before it could receive the message");
        await deliverBusy(current, threadId, row.text ?? "", { instance: instanceForBot(current, threadId), after: false, ask: row, queuedModel: selection, pasted: row.pasted, peerPicks: row.peerPicks, covered: true, typed: Boolean(row.sendId), place });
      },
      drain: drainQueuedSends,
    }, botId, threadId, ask).catch((error) => console.warn(`[quick] ask failed: ${error instanceof Error ? error.message : String(error)}`)).finally(settle);
  };
  /** settledAsk, where a chat not loaded waits for the whole of it only when the card's own rows do not show it open. */
  const settledCard = async (threadId: string, cardId: string) => {
    if (!store.loaded(threadId)) {
      if (plainlyOpen(threadId, store.activeLeaf(threadId), cardId)) return null;
      await coldLoad(store, threadId);
    }
    return settledAsk(store.messagesFor(threadId), cardId, store.activePath(threadId));
  };
  const storedCard = async (threadId: string, cardId: string) => {
    if (!store.loaded(threadId) && !store.row(threadId, cardId)) await coldLoad(store, threadId);
    return store.row(threadId, cardId);
  };
  const routes = {
    taskFrame,
    workingTask,
    cancelUsageWait: (res: ServerResponse, m: RegExpMatchArray) => {
      if (!store.bot(m[1])) return json(res, 404, { error: "no such bot" });
      cancelUsageWait?.(m[1]!, m[2]);
      return json(res, 200, { ok: true });
    },
    patchCard: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const body = await readBody(req);
      const { threadId } = bot;
      return cardAnswers.run(`${threadId}:${m[2]}`, async () => {
        // an older window's words come after this PATCH and find it by the row in memory
        if (body.answered !== undefined && !store.loaded(threadId) && store.row(threadId, m[2]!)?.card?.askUser) await coldLoad(store, threadId);
        const existing = await storedCard(threadId, m[2]!);
        if (!existing?.card) return json(res, 404, { error: "no such card" });
        const settled = body.answered !== undefined && isAskUserCard(existing) && await settledCard(threadId, existing.id);
        if (settled) return json(res, 409, { error: "question already settled", message: clientMessage(settled.message), answer: settled.answer && clientMessage(settled.answer) });
        if (queuedCardAnswer(bot.id, threadId, existing.id)) return json(res, 409, { error: "question already settled" });
        const card = { ...existing.card };
        if (body.answered !== undefined) card.answered = body.answered;
        if (body.dismissed !== undefined) card.dismissed = body.dismissed;
        const patched = store.patchMessage(threadId, existing.id, { card });
        // Only this exact PATCH can precede one older window's text-only POST.
        if (patched && body.answered !== undefined && isAskUserCard(patched)) preflights.add(patched);
        return json(res, 200, { message: patched && clientMessage(patched) });
      });
    },
    send: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray, turn: KeyedTurn) => {
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const selectedModel = bot.pendingModelSelection ?? bot.modelSelection;
      // A new claim can still have the previous dispatch stamp while it prepares.
      const liveDispatch = (current: BotRecord) => current.busy && (current.activeThreadId ?? current.threadId) === current.threadId
        ? deps.dispatchedAt?.(current.threadId) : undefined;
      const dispatch = liveDispatch(bot);
      // Stop can arrive while the body is still on its way, before a turn has an epoch.
      const stop = latestStop.get(bot)?.order ?? 0;
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "body must be a JSON object" });
      }
      const text = String(body.text ?? "").trim();
      if (!text) return json(res, 400, { error: "text required" });
      if (body.threadId !== undefined && (typeof body.threadId !== "string" || !/^[\w-]+$/.test(body.threadId))) {
        return json(res, 400, { error: "threadId must be a task id" });
      }
      if (body.shownQuestion !== undefined && typeof body.shownQuestion !== "string") {
        return json(res, 400, { error: "shownQuestion must be a question card id or empty" });
      }
      const parsedCard = body.cardId === undefined ? undefined : cardIdSchema.safeParse(body.cardId);
      if (parsedCard && !parsedCard.success) {
        return json(res, 400, { error: "cardId must be a question card id" });
      }
      noteTalked(bot.id);
      noteSendLocale(body.locale);
      // A retry carries its original task. That lets us return the canonical
      // receipt after a task switch, while a genuinely new send still has to
      // target the task that is active now.
      const sendId = parseSendId(body.sendId);
      if (isStartLine({ sendId, text }) && deps.botCaller?.(req)) return json(res, 403, { error: "owner only" });
      const queueId = parseSendId(body.queueId);
      const original = body.threadId ?? bot.threadId;
      let threadId = store.followedThread(bot, original);
      const working = (current: BotRecord) => current.busy ? (current.activeThreadId ?? current.threadId) === threadId : botHasActiveTurn(bot.id, threadId);
      // Send now passes the lines ahead of it on purpose
      if (!queueId) await turn.enter(`${bot.id}:${threadId}`);
      threadId = store.followedThread(bot, original);
      if (threadSyncGate.enabled && !queueId && !working(bot) && store.taskByThread(bot.id, threadId)) {
        await pullSyncedThread(threadId);
        threadId = store.followedThread(bot, original);
      }
      // A second import can move the bot on from the task that received the first send.
      if (sendId && threadSyncGate.enabled && !store.taskByThread(bot.id, original)) {
        for (const { threadId: saved } of bot.tasks ?? []) {
          if (saved === threadId) continue;
          const sent = await sentRow(store, saved, sendId);
          if (!sent || !store.taskByThread(bot.id, saved)) continue;
          const match = acceptedSendMatch([sent], sendId, text, resolveReplyTarget(saved, body.replyToId)?.id);
          if (match.kind === "match") return json(res, 202, sendReceipt(saved, match.message));
          return json(res, 409, { error: "sendId already belongs to another message" });
        }
      }
      if (!store.taskByThread(bot.id, threadId)) {
        return json(res, 409, { error: "the bot switched tasks before it could receive the message" });
      }
      if (!threadSyncGate.enabled) pullSyncedThread(threadId);
      // a failed recovery is logged where it runs; the send goes on
      await quickAskRecovery(threadId)?.catch(() => {});
      if (body.said && deps.callSaid?.(bot, threadId, body.said) === false) return json(res, 403, { error: "Voice calls unavailable." });
      if (sendId) {
        ensureChatLatency({ sendId, threadId });
        markChatLatency({ sendId, threadId }, "post.received");
      }
      const replyTo = resolveReplyTarget(threadId, body.replyToId);
      const call = parseCallTag(body.call);
      const queuedSend = queueId && sendId ? queuedSteeredMessage(bot.id, threadId, sendId) : null;
      const promotedCard = queuedSend && queuedSend.id === queueId ? queuedSend.answersCard : undefined;
      const fromBox = !call && !deps.botCaller?.(req);
      const shownQuestion: string | undefined = fromBox ? body.shownQuestion : undefined;
      const canPick = fromBox && !parsedCard && !queueId && !replyTo;
      const visible = canPick && shownQuestion ? await storedCard(threadId, shownQuestion) : undefined;
      const typed = !canPick ? undefined
        : shownQuestion !== undefined ? visible && questionAnsweredBy([visible], text)?.id
        : typedPick(text, store.loaded(threadId) ? store.activePath(threadId) : store.openCards(threadId, store.activeLeaf(threadId)) ?? [], () => store.activePathBack(threadId));
      // An empty link also prevents transcript replay from guessing a different question.
      const unlinked = shownQuestion === undefined || (replyTo && shownQuestion) ? undefined : "";
      const answersCard = promotedCard ?? parsedCard?.data ?? (typed && !queuedCardAnswer(bot.id, threadId, typed) && !await settledCard(threadId, typed) ? typed : unlinked);
      const acted = typeof body.actedAt === "number" && Number.isFinite(body.actedAt) && body.actedAt >= 0 ? body.actedAt : undefined;
      // the clock is read as the send arrives: waiting for the chat below must not raise the cap a stamp ahead of it is held to
      const cap = acted === undefined ? undefined : serverClockCap();
      // only a stamp ahead of the clock is held to the chat's newest one
      const ahead = acted !== undefined && acted > cap!;
      const newest = ahead ? await coldNewestStamp(store, threadId) : undefined;
      const card = answersCard ? await storedCard(threadId, answersCard) : undefined;
      const asked = card && isAskUserCard(card) ? card : undefined;
      if (answersCard && !asked) {
        return json(res, 404, { error: "no such question card" });
      }
      // a tapped choice is recorded with its answer, never before it
      const answered = answersCard ? (promotedCard ? undefined : askUserCardPatchSchema.parse(body).answered) ?? shownAnswer({ role: "user", kind: "text", text, answersCard }) : undefined;
      // two screens answering one question take turns, so the second sees the first's answer; the chat's next lines do not wait for that
      if (answersCard && cardAnswers.answering(threadId, answersCard)) turn.leave();
      return cardAnswers.answer(threadId, answersCard, answered, async (remote) => {
        const settled = answersCard && await settledCard(threadId, answersCard);
        const preflight = settled && !promotedCard && body.answered === undefined && !settled.answer && !settled.message.card?.dismissed &&
          settled.message.card?.answered === answered && preflights.delete(settled.message) && settled.message;
        const held = answersCard && queuedCardAnswer(bot.id, threadId, answersCard);
        if (settled && !preflight && (!promotedCard || settled.answer?.answersCard === promotedCard)) return json(res, 409, { error: "question already settled", message: clientMessage(settled.message), answer: settled.answer && clientMessage(settled.answer), queueId: held && held.queueId });
        const releasePreflight = () => {
          if (preflight && store.row(threadId, preflight.id) === preflight) {
            store.patchMessage(threadId, preflight.id, { card: { ...preflight.card!, answered: undefined } });
          }
        };
        if (remote) {
          releasePreflight();
          return json(res, 409, { error: "question already settled", message: clientMessage(remote) });
        }
        if (held && asked && (!promotedCard || held.queueId !== queueId)) {
          const message = { ...asked, card: { ...asked.card!, answered: held.answered } };
          return json(res, 409, { error: "question already settled", message: clientMessage(message), queueId: held.queueId });
        }
        // capped by the client's own rule, so a row stamped ahead of this clock cannot reorder the line on reload
        const sentAt = !ahead ? acted : Math.min(acted, newest === undefined ? serverSendClock([{ at: store.newestStamp(threadId) }], cap) : Math.max(cap!, newest + 1));
        // Send now on a held send: the user acted when they queued it
        const pasted = queuedSend?.pasted ?? parsePasted(body.pasted, text, Boolean(asked?.card?.options?.some((option) => choiceLabel(option) === answered)));
        const ids = Array.isArray(body.mentionIds) && body.mentionIds.every((id: unknown) => typeof id === "string") ? body.mentionIds as string[] : [];
        const at = mentionPlaces(body.mentionAt, ids);
        const peerPicks = queuedSend ? queuedSend.peerPicks : at && placedMentions(text, ids, at).map((pick) => ({ ...pick, name: store.bot(pick.id)?.name }));
        const actedAt = queuedSend?.actedAt ?? sentAt;
        const sendSeq = queuedSend?.sendSeq ?? (typeof body.sendSeq === "number" && Number.isSafeInteger(body.sendSeq) && body.sendSeq > 0 ? body.sendSeq : undefined);
        const anchor = queuedSend ? queuedSend.sentAfterId : body.sentAfterId;
        const sentAfterId = anchor === null || typeof anchor === "string" ? anchor : undefined;
        let shown = false;
        const showAnswer = (words: string | undefined) => {
          const card = answersCard && !preflight && store.row(threadId, answersCard)?.card;
          if (card && card.answered !== words) store.patchMessage(threadId, answersCard, { card: { ...card, answered: words } });
          shown = true;
        };
        const receipt = await sendSequencer.run(
          sendId ? `bot:${bot.id}:${original}:${sendId}` : undefined,
          sendFingerprint(text, replyTo?.id),
          async () => withQueuedSend(bot.id, threadId, queueId, sendId, async (queuedModel = selectedModel, earlier, promotion) => {
            if (sendId) {
              const known = takenSteer(store, bot.id, threadId, sendId) ?? await sentRow(store, threadId, sendId);
              const waiting = queuedSteeredMessage(bot.id, threadId, sendId);
              const sent = known && !waiting && (store.loaded(threadId) || known.text !== text)
                ? store.activePath(threadId).findLast(row => row.sendId === sendId) ?? known : known;
              // a line back in line after an edit: the row is the older version's
              const accepted = acceptedSendMatch(sent && (!waiting || sent.queueId === waiting.id) ? [sent] : [], sendId, text, replyTo?.id);
              if (accepted.kind === "conflict") {
                throw Object.assign(new Error("sendId already belongs to another message"), { status: 409 });
              }
              if (accepted.kind === "match" && promotion && accepted.message.queued && accepted.message.queueId === queueId) {
                promotion.stale = true;
                return { ok: true as const, queued: true as const, queueId, threadId, actedAt, sentAfterId, waited: true };
              }
              if (accepted.kind === "match") return sendReceipt(threadId, accepted.message);
              const queued = queuedSteeredMessage(bot.id, threadId, sendId);
              if (queued) {
                if (queued.text !== text || queued.replyToId !== replyTo?.id) {
                  throw Object.assign(new Error("sendId already belongs to another message"), { status: 409 });
                }
                if (queueId !== queued.id) {
                  return { ok: true as const, queued: true as const, queueId: queued.id, threadId, turnModel: queued.turnModel, actedAt: queued.actedAt, sentAfterId: queued.sentAfterId, waited: queued.waited, reason: queued.reason };
                }
              } else if (queueId) {
                return { ok: true as const, cancelled: true as const, threadId };
              }
            }

            // a busy send is routed and steered off the active branch: a chat not in memory lands first rather than be read here, and no later send passes one that waits
            if (!store.loaded(threadId) && (landing.has(threadId) || bot.busy || botHasActiveTurn(bot.id, threadId))) {
              landing.add(threadId);
              await coldLoad(store, threadId);
              landing.delete(threadId);
            }
            const latest = latestStop.get(store.taskByThread(bot.id, threadId) ?? bot);
            if ((latest?.order ?? 0) > stop || isSendCancelled(sendId) || isSendCancelled(queueId)) {
              return { ok: true as const, cancelled: true as const, threadId };
            }

            const currentAtStart = store.bot(bot.id);
            if (!currentAtStart) throw Object.assign(new Error("no such bot"), { status: 404 });
            if (!store.taskByThread(currentAtStart.id, threadId)) {
              throw Object.assign(new Error("the target task no longer exists"), { status: 409 });
            }
            if (currentAtStart.threadId !== threadId) {
              throw Object.assign(new Error("the bot switched tasks before it could receive the message"), {
                status: 409,
              });
            }

            const instance = instanceForBot(currentAtStart, threadId);
            const adapter = instance?.adapter;
            if (promotion) {
              const targeted = body.dispatchKey !== undefined;
              const active = currentAtStart.busy || botHasActiveTurn(bot.id, threadId);
              const current = liveDispatch(currentAtStart);
              if (promotion.retryAccount || (!targeted && active && (current === undefined || promotion.interruptDispatch !== current))) {
                promotion.stale = true;
                return { ok: true as const, queued: true as const, queueId, threadId, actedAt, sentAfterId, waited: true };
              }
              if (dispatch !== current || (targeted && active && body.dispatchKey !== deps.dispatchKey?.(threadId))) {
                promotion.ownTurn = true;
                return { ok: true as const, queued: true as const, queueId, threadId, actedAt, sentAfterId, waited: true };
              }
              promotion.ownTurn = takesOneLine(currentAtStart, queuedModel, adapter);
            }
            const human = !deps.botCaller?.(req);
            const said = { id: newId(), at: Date.now(), role: "user" as const, kind: "text" as const, text, sendId, pasted, call, answersCard, actedAt, sendSeq, sentAfterId };
            const order = human && answersCard ? startOrder(() => store.activePathBack(threadId), said) : undefined;
            const page = order?.universe === said.id && instance && supportsWorkspaceFiles(instance.driverKind) ? layUniverse(ensureWorkspace(bot.id), said.id, order.picked!) : null;
            const card = page ? page.card : human && !queueId && !working(currentAtStart) ? await startQuestion(said, process.env.OMB_DESKTOP_DIR) : null;
            if (card) {
              const message = store.appendMessage(threadId, page ? { ...said, at: page.at } : said);
              if (page) store.appendMessage(threadId, { role: "bot", kind: "text", text: page.line });
              else store.titleTaskFromFirstMessage(bot.id, text, threadId);
              store.appendMessage(threadId, { role: "bot", kind: "options", card });
              turn.leave();
              return { ok: true as const, ...(!working(currentAtStart) && { idle: true as const }), threadId, message };
            }
            // What the bot does with these words goes along only at the start of a turn.
            const after = body.deliver === "after" || Boolean(!queueId && order && (!order.told || order.universe));
            const ownerOrder = nextOwnerOrder?.();
            const syncUntil = !queueId && threadSyncGate.enabled && !working(currentAtStart) ? syncHold.until(threadId) : undefined;
            if (syncUntil !== undefined) {
              const held = queueSteeredMessage(bot.id, threadId, text, {
                replyToId: replyTo?.id, sendId, pasted, peerPicks, selection: queuedModel, syncUntil, call, answersCard, actedAt, sendSeq, sentAfterId, waited: true,
                prompt: promptWithReply(asked ? cardPrompt([store.findLastOnPath(threadId, isAskUserCard)].filter((row) => row !== undefined), asked, text) : text, replyTo, cfg.profile?.name?.trim() || "User"),
              }, store);
              if (ownerOrder !== undefined) onOwnerMessage?.({ botId: bot.id, threadId, text, order: ownerOrder, queueId: held.id });
              markChatLatency({ sendId, threadId }, "queue.decided", { queueId: held.id });
              return { ok: true as const, queued: true as const, reason: "sync" as const, queueId: held.id, threadId, turnModel: queuedModel, actedAt, sentAfterId };
            }
            const switched = hasQueuedSwitch(currentAtStart, threadId, queuedModel, queueId);
            const steering = Boolean(currentAtStart.busy && !switched && (!deps.reportTurnThreads?.has(threadId) || answering(threadId, text)) && steersSend(adapter, currentAtStart.busy, after));
            cancelUsageWait?.(bot.id, undefined, steering);
            // a turn that lets other PCs' lines in first may have claimed the bot since this send arrived
            noteTalked(bot.id);
            // Claude can accept the message inside its live turn. A turn-start
            // claim also counts as active while prepareModelContext is running:
            // busy flips only after preparation, so without this check rapid
            // sends race the claim and receive a false busy rejection.
            if (currentAtStart.busy || botHasActiveTurn(bot.id, threadId)) {
              // a call order waited for a yes; it goes to the bot, never to Quick answers
              const gate: QuickGate | undefined = !call?.order && quick && !switched && !answering(threadId) ? {
                bot: currentAtStart, threadId, text, instance: instanceForBot(currentAtStart, threadId),
                // read only once a rule needs it: a claimed turn may still be waiting for Map's load of this chat
                get messages() { return store.activePath(threadId); },
                deliverAfter: after, replyTo, queueId, answersCard, room: Boolean(store.groupByThread(threadId)), accountReady: quick.accountReady(currentAtStart, threadId),
              } : undefined;
              if (quick && gate && routesQuick(gate)) {
                const message = store.appendMessage(threadId, { role: "user", kind: "text", text, sendId, pasted, peerPicks, quick: { state: "asked" }, call, answersCard, actedAt, sendSeq, sentAfterId });
                if (ownerOrder !== undefined) onOwnerMessage?.({ botId: bot.id, threadId, text, order: ownerOrder, messageId: message.id });
                markChatLatency({ sendId, threadId, userMessageId: message.id }, "queue.decided");
                startQuick(quick, bot.id, threadId, message);
                return { ok: true as const, quick: true as const, threadId, message };
              }
              // a peer-watched turn owes the person its own tagged line; the voice reads out the short answer to a spoken one
              const ack = !hasPeerWatch(threadId) && (isSpokenRequest({ sendId, call }) || Boolean(quick && gate && !call && routesAck(gate)));
              const delivery = deliverBusy(currentAtStart, threadId, text, { queuedModel, instance, promotion, replyTo, sendId, pasted, peerPicks, queueId, dispatchKey: body.dispatchKey, after, call, answersCard, actedAt, sendSeq, sentAfterId, waited: queuedSend?.waited, covered: ack, ownerOrder, typed: Boolean(sendId) && human, human });
              turn.leave();
              return await delivery;
            }
            if (earlier) return { ok: true as const, queued: true as const, queueId, threadId, actedAt, sentAfterId, waited: true };
            const start = (onStored?: (message: Message) => void) => startTurn(bot.id, text, { ...(!human && { botCaller: true }), threadId, queuedModel: queuedModel === currentAtStart.modelSelection ? undefined : queuedModel, replyTo, sendId, pasted, peerPicks, call, answersCard, actedAt, sendSeq, sentAfterId, waited: queuedSend?.waited, ...(ownerOrder !== undefined ? { ownerOrder } : {}), onStored });
            // a card's answer and a held send are settled by how the start ends; the question shows its answer once the line is stored
            const started = queueId ? start() : answersCard ? start(() => showAnswer(answered)) : onceStored(start);
            turn.leave();
            return sendPostReceipt(await started, threadId);
          }, selectedModel),
          turn.leave,
        ).catch((error) => {
          releasePreflight();
          throw error;
        }).finally(() => { if (queueId) drainQueuedSends(); });
        if ("cancelled" in receipt) {
          releasePreflight();
          if (shown) showAnswer(undefined);
        } else showAnswer(answered);
        markChatLatency({ sendId, threadId }, "post.receipt");
        return json(res, 202, receipt);
      });
    },
    deleteQueued: async (res: ServerResponse, m: RegExpMatchArray, stopped = false) => {
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const queueId = m[2];
      const result = cancelSteeredMessage(bot.id, queueId, store, stopped);
      if (!result.cancelled) {
        if (result.running) return json(res, 200, { cancelled: false, running: true });
        return json(res, 404, { error: "no such queued message" });
      }
      store.withdrawOwedTurn(bot.id, queueId, stopped);
      if (result.send) broadcast({ kind: "queue.cancelled", botId: bot.id, sends: [result.send] });
      return json(res, 200, { ok: true, cancelled: true, send: result.send });
    },
    edit: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const messageId = m[2];
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const body = await readBody(req);
      const text = String(body.text ?? "").trim();
      if (!text) return json(res, 400, { error: "text required" });
      const added = parsePasted(body.pasted, text, false);
      if (!store.loaded(bot.threadId)) await coldLoad(store, bot.threadId);
      noteTalked(bot.id);
      const { threadId } = bot;
      const promptOf = (words: string, { replyToId, answersCard }: Pick<Message, "replyToId" | "answersCard">) => {
        const card = answersCard ? store.row(threadId, answersCard) : undefined;
        return promptWithReply(
          card && isAskUserCard(card) ? cardPrompt(pathSince(store, threadId, card.id)?.reverse() ?? [], card, words) : words,
          replyToId ? resolveReplyTarget(threadId, replyToId) : undefined, cfg.profile?.name?.trim() || "User");
      };
      const tellWaiting = () => broadcast({ kind: "queue.waiting", botId: bot.id, threadId, queued: waitingSends()[threadId] ?? [] });
      if (rewordQueuedSend(store, bot.id, threadId, messageId, text, added, (item) => promptOf(text, item))) {
        tellWaiting();
        return json(res, 202, { ok: true, queued: true });
      }
      const working = botHasActiveTurn(bot.id, threadId) ? stopTarget(bot) : undefined;
      if (working && (body.expectedSelection || working.threadId !== threadId)) {
        return json(res, 409, { error: "the bot is working - stop it before editing" });
      }
      if (body.expectedSelection) {
        if (!sameModelSelection(bot.modelSelection, body.expectedSelection)) {
          return json(res, 409, { error: "the model changed before the reply could be rerun" });
        }
        // The edit already carries the original row id. A successful
        // branch gets a fresh id, even when the prompt text is identical.
        const stop = latestStop.get(bot);
        if (!stop?.settled || stop.threadId !== bot.threadId || stop.selection !== bot.modelSelection ||
            store.findLastOnPath(bot.threadId, (row) => wasTyped(row) && !row.queued)?.id !== messageId) {
          return json(res, 409, { error: "the switch was cancelled" });
        }
      }
      // a line that left the queue while its editor was open
      const source = store.row(bot.threadId, messageId) ?? store.findLast(bot.threadId, (msg) => msg.queueId === messageId);
      if (!source || source.role !== "user" || source.kind !== "text") {
        return json(res, 404, { error: "only user messages can be edited" });
      }
      // read the task record before the edit is saved, as a send does: one that will not read refuses the edit
      // instead of leaving the edited message without a reply
      taskPacketForWrite(bot.threadId);
      if (!instanceForBot(bot)) {
        return json(res, 409, {
          error: `provider instance "${bot.modelSelection.instanceId}" is unavailable - pick another model in settings`,
        });
      }
      const letGo = working && holdQueuedSends(bot.id);
      const gone = pathSince(store, threadId, source.id)?.reverse() ?? [];
      const asked = [runningLine(bot.id), ...store.owedTurns().filter((turn) => turn.threadId === threadId).map(({ lineId }) => lineId)];
      const open = new Set(asked.flatMap((id) => (id && pathSince(store, threadId, id)) || []).map(({ id }) => id));
      // a later line the stopped reply was for waits again; one that is answered, or answers a row that goes, does not
      const again = gone.filter((row, at) => at && open.has(row.id) && answersQuestion(row) && !row.queued && (!row.quick || row.steered) &&
        !answeredBy(gone.slice(at + 1)) && !answersOneOf(gone.slice(0, at), row))
        .map((row) => ({ row, prompt: promptOf(row.text ?? "", row) }));
      let returned: ReturnType<typeof cancelQueuedSends> = [];
      let saved = false;
      try {
        const stopped = !working || (await stopReply(bot, threadId, { routineRun: working.routineRun, requireSettled: true, editing: true })).stopped;
        // nothing waits from here to the turn-start claim, so two racing edits can never both get past this check
        if (!stopped || bot.threadId !== threadId || botHasActiveTurn(bot.id, threadId)) {
          return json(res, 409, { error: "the bot is working - stop it before editing" });
        }
        // the old words may still wait in line behind this row
        const oldQueue = source.queued || source.quick?.state === "handoff" ? source.queueId : undefined;
        // read again: a step can end while the reply stops
        const done = working || body.expectedSelection ? doneSteps(pathSince(store, threadId, source.id)?.reverse() ?? []) : source.doneBefore;
        const waiting = (waitingSends()[threadId] ?? []).filter(line => line.queueId !== oldQueue).map((line) => ({ ...line, id: line.queueId, at: 0, role: "user" as const, kind: "text" as const }));
        const answers = waitingAnswers(gone, waiting);
        const rewound = bot.rewound;
        let restoreQueue: (() => void) | undefined;
        let message: Message | null;
        try {
          message = store.branchMessage(threadId, source.id, text, keptPasted(source, text, added), done, () => {
            store.patchBot(bot.id, { rewound: true });
            returned = editQueuedSends(store, bot.id, threadId, oldQueue, answers, again, undo => { restoreQueue = undo; });
          });
        } catch (error) {
          try {
            restoreQueue?.();
          } finally {
            if (bot.rewound !== rewound) store.patchBot(bot.id, { rewound });
          }
          throw error;
        }
        if (!message) return json(res, 404, { error: "no such message" });
        saved = true;
        if (returned.length) broadcast({ kind: "queue.cancelled", botId: bot.id, sends: returned });
        if (again.length) tellWaiting();
        // Invalidate both pre-Stop and post-Stop sends without restoring the initial generation.
        beginStop(bot, threadId, false, null);
        const replyTo = message.replyToId ? resolveReplyTarget(threadId, message.replyToId) : undefined;
        const ownerOrder = nextOwnerOrder?.();
        await startTurn(bot.id, text, { userMessage: message, owed: true, replyTo, ...(ownerOrder !== undefined ? { ownerOrder } : {}) });
      } finally {
        if (letGo) {
          letGo();
          if (saved) drainQueuedSends();
        }
      }
      return json(res, 202, { ok: true, returned });
    },
    activeBranch: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const working = () => bot.busy || deps.preparing?.(bot.id);
      if (working()) return json(res, 409, { error: "the bot is working - stop it before switching versions" });
      const messageId = String((await readBody(req)).messageId ?? "");
      if (!store.row(bot.threadId, messageId)) return json(res, 404, { error: "no such message" });
      const { threadId } = bot;
      if (!store.loaded(threadId)) await coldLoad(store, threadId);
      if (working() || bot.threadId !== threadId) return json(res, 409, { error: "the bot is working - stop it before switching versions" });
      cancelUsageWait?.(bot.id);
      const leaf = store.setActiveLeaf(bot.threadId, messageId);
      if (!leaf) return json(res, 404, { error: "no such message" });
      // provider sessions still hold the other branch - next turn replays
      store.patchBot(bot.id, { rewound: true });
      return json(res, 200, { activeLeafId: leaf });
    },
    respond: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray, desktop = false) => {
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const body = await readBody(req);
      const behavior = requestBehavior(body.behavior);
      if (!behavior) return json(res, 400, { error: "behavior must be allow, deny, or answer" });
      if (resolveAndSendRoutine(res, {
        botId: bot.id,
        botName: bot.name,
        threadId: bot.threadId,
        requestId: String(body.requestId),
        behavior,
      })) return;
      // peer-approval intercept: harness-native cards carry a requestId
      // that lives in peer-approval's pending map. Resolve them here so
      // the provider adapter never sees a request it didn't raise.
      if (resolvePeerComms(approvalBus, String(body.requestId), behavior)) {
        return json(res, 200, { ok: true, outcome: behavior === "allow" ? "allowed-once" : "rejected" });
      }
      const outcome = await answerRequest(bot.threadId, instanceForBot(bot)?.instanceId ?? "", String(body.requestId), behavior, body.message, { id: bot.id, name: bot.name }, desktop ? "desktop" : undefined);
      return sendAnswer(res, outcome);
    },
    prewarmBot,
    prewarm: async (res: ServerResponse, m: RegExpMatchArray) => {
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const starting = deps.engineReady?.(bot);
      if (starting) {
        void starting.then(() => {
          const instance = store.bot(bot.id) === bot ? instanceForBot(bot) : null;
          if (instance) prewarmBot(bot, instance);
        });
        return json(res, 200, { ok: true, prepared: false, reason: "the engine is starting" });
      }
      const instance = instanceForBot(bot);
      if (!instance) return json(res, 404, { error: "no such provider instance" });
      if (typeof instance.prepare !== "function") {
        loadChat(bot.threadId);
        return json(res, 200, { ok: true, prepared: false, reason: "driver has no prepare" });
      }
      prewarmBot(bot, instance);
      return json(res, 200, { ok: true, prepared: true });
    },
    interrupt: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const rawBody = await readBody(req);
      if (rawBody !== null && (typeof rawBody !== "object" || Array.isArray(rawBody))) {
        return json(res, 400, { error: "body must be a JSON object" });
      }
      const body = rawBody ?? {};
      const requireSettled = body.requireSettled === true;
      const expectedThreadId = body.threadId;
      if (expectedThreadId !== undefined && (typeof expectedThreadId !== "string" || !/^[\w-]+$/.test(expectedThreadId))) {
        return json(res, 400, { error: "threadId must be a task id" });
      }
      const { routineRun, threadId: stoppedThreadId } = stopTarget(bot);
      if (body.dispatchKey != null && (expectedThreadId !== stoppedThreadId || body.dispatchKey !== deps.dispatchKey?.(stoppedThreadId))) {
        return json(res, 200, { ok: true, stopped: false, returned: [] });
      }
      if (routineRun) {
        if (expectedThreadId !== undefined && runThread(routineRun) !== expectedThreadId) {
          return json(res, 409, { error: "this bot is running a routine in another conversation" });
        }
        return json(res, 200, { ok: true, ...await stopReply(bot, stoppedThreadId, { routineRun, requireSettled }) });
      }
      if (expectedThreadId !== undefined && (bot.threadId !== expectedThreadId || stoppedThreadId !== expectedThreadId)) {
        return json(res, 409, { error: "the bot switched tasks before it could be interrupted" });
      }
      if (requireSettled && !(bot.busy || botHasActiveTurn(bot.id))) {
        cancelUsageWait?.(bot.id);
        return json(res, 200, { ok: true, stopped: false, returned: [] });
      }
      if (requireSettled && !instanceForBot(bot, stoppedThreadId) && !deps.continuations?.hasDiverted(bot.threadId)) {
        cancelUsageWait?.(bot.id);
        return json(res, 409, { error: "the waiting turn cannot be interrupted" });
      }
      return json(res, 200, { ok: true, ...await stopReply(bot, stoppedThreadId, { requireSettled }) });
    },
    resumeTask: async (res: ServerResponse, m: RegExpMatchArray) => {
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      cancelUsageWait?.(bot.id);
      const conversation = store.conversationForBot(bot.id, m[2]);
      if (!conversation) return json(res, 404, { error: "no such task" });
      if (conversation.group) {
        if (conversation.group.hosted) return json(res, 409, { error: "team rooms don't continue tasks" });
        if (conversation.group.threadId !== m[2]) {
          return json(res, 409, { error: "switch to this channel task before continuing it" });
        }
        settleGroupRecovery(conversation.group.id, m[2]);
      } else if (bot.threadId !== m[2]) {
        return json(res, 409, { error: "switch to this task before continuing it" });
      }
      const packet = taskPacketForWrite(m[2]);
      if (!packet || !isRecoveryFlushReason(packet.flushReason) || isCompletedTaskRecord(packet)) {
        return json(res, 409, { error: "this task has no interrupted work to continue" });
      }
      if (conversation.group) {
        // a Stop ended the whole line on purpose; a restart also cut off its other responders
        const newest = packet.flushReason === "stop" ? undefined : packet.instructionId;
        const cutOff = cutOffBots(packet);
        const prompt = (lineId?: string) => {
          const line = lineId && lineId !== newest ? store.row(m[2], lineId) : undefined;
          return line?.council && line.text ? `${TASK_RESUME_PROMPT}\n\nThe interrupted question was:\n${line.text}` : TASK_RESUME_PROMPT;
        };
        // each bot goes back to its own line
        const own = cutOff.length ? cutOff.find((cut) => cut.botId === bot.id)?.lineId : newest;
        const answered = (botId: string, lineId?: string) => Boolean(newest && lineId && store.groupAnswer(m[2], lineId, botId));
        const over = answered(bot.id, own);
        if (!over) startGroupCardContinuation(conversation.group.id, m[2], bot.id, prompt(own), own);
        // bots the restart cut off beside this one continue beside it again
        for (const { botId, lineId } of cutOff) {
          if (botId === bot.id || answered(botId, lineId) || !store.conversationForBot(botId, m[2])) continue;
          startGroupCardContinuation(conversation.group.id, m[2], botId, prompt(lineId), lineId);
          void taskResumes.request(botId, m[2], queueMark()).catch(() => {});
        }
        if (newest) startOwedGroupRounds(conversation.group.id, m[2], newest, ...cutOff.flatMap(({ lineId }) => lineId ?? []));
        if (over) return json(res, 202, { ok: true, pending: false });
      }
      const result = await taskResumes.request(bot.id, m[2], queueMark());
      drainQueuedSends();
      return json(res, 202, { ok: true, pending: result.pending });
    },
    taskRecovery: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const conversation = store.conversationForBot(bot.id, m[2]);
      if (!conversation) return json(res, 404, { error: "no such task" });
      const task = conversation.group ? undefined : store.taskByThread(bot.id, m[2]);
      if (!conversation.group && !task) return json(res, 404, { error: "no such task" });
      const body = await readBody(req);
      if (body !== null && (typeof body !== "object" || Array.isArray(body))) {
        return json(res, 400, { error: "body must be a JSON object" });
      }
      // read after the await: an earlier snapshot is compared against a packet a
      // concurrent Stop may already have replaced, and then overwrites it
      const packet = taskPacketForWrite(m[2]);
      if (!packet) return json(res, 404, { error: "this task has no saved record" });
      if (!shouldStampRecoveryDismiss(packet, body ?? {})) {
        return json(res, 200, { ok: true, skipped: true });
      }
      const saved = persistTaskPacket(stampTaskResumePacket(packet, "progress", {
        now: Date.now(),
        turnsAtWrite: task?.usage?.turns ?? packet.turnsAtWrite,
      }));
      return saved
        ? json(res, 200, { ok: true })
        : json(res, 409, { error: "task record could not be saved" });
    },
    createTask: async (res: ServerResponse, m: RegExpMatchArray, page: BotPage) => {
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      if (botHasActiveTurn(bot.id)) {
        return json(res, 409, { error: "this bot is working - let it finish before starting a task" });
      }
      // one chat per bot: native clients and MCP create_task get the chat it already has
      const task = store.activeTask(bot.id);
      if (!task) return json(res, 500, { error: "this bot has no chat" });
      return json(res, 200, { bot: await page({ ...bot }), task: wireTask(task) });
    },
    switchTask: async (res: ServerResponse, m: RegExpMatchArray, url: URL, page: BotPage) => {
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      // Switching away from the thread that owns the live process loses
      // interrupt targeting. Aligning the open chat onto that thread is safe.
      if (!canSwitchWhileWorking(m[2], workingTask(bot))) {
        return json(res, 409, { error: "this bot is working - stop it before switching tasks" });
      }
      if (threadSyncGate.enabled) {
        await pullSyncedThread(m[2]);
        const current = store.bot(bot.id);
        if (!current) return json(res, 404, { error: "no such bot" });
        const claimed = turnStartClaims.get(bot.id);
        const active = claimed ?? workingTask(current);
        if (!canSwitchWhileWorking(m[2], active)) return json(res, 409, { error: "this bot is working - stop it before switching tasks" });
      } else pullSyncedThread(m[2]);
      if (bot.threadId !== m[2] && store.taskByThread(bot.id, m[2]!) && runThread(routines!.activeRunForBot(bot.id) ?? {}) !== m[2]) cancelUsageWait?.(bot.id);
      const switched = store.switchTask(bot.id, m[2]);
      if (!switched) return json(res, 404, { error: "no such task" });
      if (url.searchParams.get("messages") !== "0") return json(res, 200, { bot: await taskFrame(switched, page) });
      // the slim answer never waits on the chat
      void taskFrame(switched, page).catch((error) => console.error("task switch frame failed", switched.id, error));
      return json(res, 200, { bot: { ...wireBot(switched), tasks: store.tasks(switched.id).map(wireTask) } });
    },
    patchTask: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray, page: BotPage) => {
      const body = await readBody(req);
      const task = store.renameTask(m[1], m[2], String(body.title ?? ""));
      if (!task) return json(res, 404, { error: "no such task" });
      await taskFrame(store.bot(m[1])!, page);
      return json(res, 200, { task: wireTask(task) });
    },
    secretCard: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const body = await readBody(req);
      const threadId = String(body.threadId ?? "");
      const message = secretMessage(m[1], threadId, m[2]);
      if (!message?.secret) return json(res, 404, { error: "no such credential request" });
      if (message.secret.retired) return json(res, 409, { error: "this credential request was asked again below" });
      if (m[3] === "provided") {
        if (message.secret.dismissed) return json(res, 409, { error: "this credential request was dismissed" });
        if (!credentialIsConfigured(cfg, credentialCardTarget(message.secret))) {
          return json(res, 409, { error: `${message.secret.label} was not saved yet` });
        }
        resumeSecretCard(m[1], threadId, message.id, "provided");
        return json(res, 200, { provided: true, resumed: true });
      }
      if (m[3] === "resume") {
        const outcome = credentialResumeOutcome(message.secret);
        if (!outcome) {
          return json(res, 409, { error: "this credential request is not ready to resume" });
        }
        if (outcome === "provided" && !credentialIsConfigured(cfg, credentialCardTarget(message.secret))) {
          return json(res, 409, { error: `${message.secret.label} is no longer configured` });
        }
        resumeSecretCard(m[1], threadId, message.id, outcome);
        return json(res, 200, { resumed: true });
      }
      if (!message.secret.provided) resumeSecretCard(m[1], threadId, message.id, "dismissed");
      return json(res, 200, { dismissed: true, resumed: true });
    },
    connectorCard: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray, url: URL, method: string) => {
      const body = method === "POST" ? await readBody(req) : {};
      const threadId = String(method === "GET" ? url.searchParams.get("threadId") ?? "" : body.threadId ?? "");
      const message = connectorMessage(m[1], threadId, m[2]);
      if (!message?.connector) return json(res, 404, { error: "no such connection request" });
      const connector = message.connector;
      if (m[3] === "authorize" && method === "POST") {
        store.patchMessage(threadId, message.id, {
          connector: { ...connector, status: "authorizing", error: undefined, dismissed: false },
        });
        try {
          return json(res, 200, await composio.authorizeService(cfg, connector.slug));
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          store.patchMessage(threadId, message.id, {
            connector: { ...connector, status: "failed", error: detail.slice(0, 180) },
          });
          throw error;
        }
      }
      if (m[3] === "status" && method === "GET") {
        const state = (await composio.connectionStatus(cfg, [connector.slug]))[connector.slug];
        const failed = /failed|expired|revoked|error/i.test(state?.status ?? "");
        const next = {
          ...connector,
          status: state?.connected ? ("connected" as const) : failed ? ("failed" as const) : ("authorizing" as const),
          error: failed ? `Connection ${state?.status ?? "failed"}` : undefined,
        };
        store.patchMessage(threadId, message.id, { connector: next });
        if (state?.connected) maybeResumeConnectors(m[1], threadId, connector.resumeKey);
        return json(res, 200, { connected: Boolean(state?.connected), pending: Boolean(state?.pending), status: state?.status });
      }
      if (m[3] === "resume" && method === "POST") {
        const resumed = maybeResumeConnectors(m[1], threadId, connector.resumeKey);
        return resumed
          ? json(res, 200, { resumed: true })
          : json(res, 409, { error: "finish connecting every requested app first" });
      }
      if (m[3] === "dismiss" && method === "POST") {
        store.patchMessage(threadId, message.id, { connector: { ...connector, dismissed: true } });
        return json(res, 200, { dismissed: true });
      }
      return json(res, 405, { error: "method not allowed" });
    },
  };
  return { ...routes, send: (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => posts.hold((turn) => routes.send(req, res, m, turn)) };
}
