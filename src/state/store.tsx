// Server-backed store. The React app holds no transports of its own:
// it dispatches typed commands over HTTP and folds the one SSE event
// stream from the harness server into local state. The reducer stays
// pure; everything async lives in the wrapped dispatch + SSE fold.
import { noteMemoryFrame, noteMemorySnapshot } from "@/lib/memory-clean-events";
import { forgetMemory } from "@/lib/memory-last";
import { askReadsAgain, cancelPress, fetchResponse, once, request, responseBody } from "@/lib/api-request";
import { createErrorBanner } from "@/lib/error-banner";
import { activeLocale, t } from "@/lib/i18n";
import {
  createContext,
  use,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { SAME_BOT_SEND_PREFIX, isVoiceLine } from "../../shared/live-call";
import { pickedList } from "../../shared/chat-options";
import type { MentionPick } from "../../shared/mention-picks";
import { answerText, shownAnswer } from "../../shared/open-question";
import { isRealTime } from "../../shared/real-time";
import { createCardAnswerGate, updateOpenRequests, walkVisible } from "@/lib/open-question";
import { usePeerPreviews } from "./peer-preview";
import { ServerError } from "@/lib/server-error-text";
import { usageInstances, usageReport } from "./usage-instances";
import { routineChatOnScreen, unseenRunsInChat, unseenWakeChat, wakeReplyId } from "@/lib/routine-ring";
import { currentCall, turnCompleted } from "@/lib/call";
import { callTaken, queueCancelled, voiceAnswered, voiceSettled } from "@/lib/live-call/active";
import { showNotification, type NotificationTarget } from "@/lib/notify";
import { speaker } from "@/lib/tts";
import { preferredStartupSelectionId } from "@/lib/sidebar-order";
import { loadSidebarOrder } from "@/lib/sidebar-preferences";
import { loadReplyStyle } from "@/lib/reply-style";
import { begunAt, nextTurnOrigins, turnOriginRow, turnStart, type WorkStart } from "@/lib/turn-origin";
import { appSettingsNavigation } from "@/lib/settings-chrome";
import { createBotPatchQueue, type GroupUpdatePatch, type LanePlace } from "./bot-patch-queue";
import { createViewedReplies } from "./viewed-replies";
import { canPrefetchChat, chatFrameAfterSnapshot, createChatSnapshotLoad, firstChatPeripherals, isChatFrame, reconcileCoveredChatFrame, scheduleDeferredInstancesLoad } from "./first-chat-snapshot";
import { createOpenChatFirst } from "./open-chat-first";
import { idleSnapshotCache, readSnapshotCache, writeSnapshotCache, type CachedSnapshot } from "./snapshot-cache";
import { questionWaiting, usePendingAlerts } from "./group-question-alerts";
import { alertWasRead } from "../../shared/alert";
import { serverTime } from "../../shared/send-clock";
import { botCopy } from "./bot-copy";
import { keepFaces, retryAvatars } from "@/lib/avatar-keep";
import { botFace } from "@/components/Avatar";
import { botNotifyIconPath } from "../../shared/bot-avatar";
import { ReconnectingCueProvider } from "@/components/ReconnectingCue";
import { roomFileRemoved } from "@/components/RoomMedia";
import { completedReopenDismissals } from "@/lib/task-recovery";
import { markUnreadPatch } from "@/lib/unread";
import { groupPresencePrediction, withGroupResponder } from "@/lib/group-routing";
import { mainSpeakerId } from "@/lib/group-speakers";
import { joinedRoomIdOf, roomFileRefusal, sendToRoom, type RoomProblem } from "@/lib/team-rooms";
import { askJoinedAgain, holdsJoinedRoom, joinedRoomToKeep, noteJoinedFrame, readJoinedRoom, restoreJoinedRoom, watchJoinedRooms } from "@/lib/joined-rooms";
import { firstListAsked } from "@/lib/first-list";
import { BOARD_CHANGED_EVENT, isForumSelection } from "@/lib/board";
import { closeGroupArchive, groupArchiveThread, groupTaskTicket, prependGroupArchive, showGroupTask } from "@/lib/group-archive";
import { firstBotsHeader, noteCacheLoaded } from "@/lib/cold-open-timing";
import { noteDispatch, reportChatSwitch, watchChatInput } from "@/lib/chat-switch-diag";
import { watchListPress } from "@/lib/list-press";
import { watchOnePress } from "@/lib/one-press";
import { LIVE_EVENTS_WAKE_QUIET_MS, openLiveEvents, runOrReport, snapshotCoversHello } from "@/lib/live-events";
import { relaySignInSite } from "@/lib/devices-setup";
import { leaveSignedOut, sessionLive, sessionState } from "@/lib/signed-out";
import { statsSwitchMoved, trackReplyText, trackStream } from "@/lib/usage-stats";
import { trackAction } from "@/lib/usage-stats-actions";
import { holdReload } from "@/lib/reload-hold";
import { usageBoardFrame, usageBoardReconnected } from "@/lib/usage-board-client";
import { pictureLanded } from "@/lib/use-picture-retry";
import { notePageIn } from "@/lib/use-when-back";
import { cutRoomSends, resumeRoomSend, returnRoomLine } from "@/lib/room-drafts";
import { boxFiles, composeMessage, isLongPaste, type Attachment } from "@/lib/composer-attachments";
import { noAnswer, uploadsOffline, uploadsOnline, watchUploadLink } from "@/lib/upload-link";
import { dropWaitingFiles, filesOf, keepWaitingFiles, loadWaitingFiles, needsUpload, uploadWaitingFiles, waitingFiles, waitingText } from "@/lib/waiting-files";
import { canFollowLine, claimLine, hasLineLocks, letLineGo, linesPaused, needsClaim, pauseLines } from "@/lib/line-lock";
import { CHANGES_KEY, FAILED_SENDS_KEY, botDraftId, boxInUse, changeEnded, confirmUnconfirmedSend, draftChangedElsewhere, forgetBotDrafts, groupDraftId, keepUnconfirmedSend, keepWaitingChange, recoverFailedComposerSend, releaseEdits, rememberFailedComposerSend, returnLineEdit, returnedQueuedDraft, returnSendsToComposer, saveLate, takeClosedRoomHold, takeQueuedDraft, unconfirmedSend, unconfirmedSends, unsentChips, waitingChanges, type UnconfirmedRecord } from "@/lib/drafts";
import { ConnectionError } from "@/lib/error-text";
import { hapticTick } from "@/lib/phone-swipe";
import { savingBotFields, savingGroupName } from "@/lib/saved-field";
import { bulletinSaved } from "@/lib/room-bulletin";
import { isLiveArrival, isReply, isShortVersion, withoutNotices, type CountedMessage } from "@/lib/shown-message";
import { arrivalChatForFrame, arrivalChatForRoutinePatch, noteArrival } from "@/lib/arrival-glow";
import {
  acceptedSendPaint,
  applyOptimisticBusy,
  carriesReply,
  clearAcceptedThinking,
  composerIsBusy,
  dropIdleAcceptedThinking,
  forgetAcceptedSend,
  hasAcceptedThinking,
  holdAcceptedSend,
  nextSendSeq,
  noteServerTime,
  receiptRejectsAcceptedSend,
  rememberAcceptedSend,
  sendClock,
  sendAnchor,
  settleAcceptedSend,
  shouldDropQueueChip,
  streamAnchor,
  withAcceptedMessages,
  type AcceptedSend,
} from "@/lib/send-accept";
import {
  applyStreamDelta,
  currentTurnId,
  heardEngine,
  hydrationTurnThread,
  idleSnapshotCoversStart,
  isCurrentTurnCompletion,
  isCurrentTurnEvent,
  isReplacementTurnStart,
  liveReply,
  liveTurnIdAfter,
  liveTurnIdAfterDispatch,
  nextStreamState,
  rampStream,
  rememberStreamTail,
  retargetStreamTurn,
  revealStream,
  streamResetFor,
  writeStreamDelta,
  type TurnEvent,
  type TurnStreamState,
} from "@/lib/turn-stage";
import { parseWorkerLaunch, WORKER_STATUS_LIMIT, workerProjection } from "@/lib/worker-runs";
import { placedRow, roomRows, settledRows, withOlderRows } from "./row-places";
import { heldRows, sameAnswer, shownModelSelection, terminalAttentionKey, terminalPanesForBot, messageIsAncestor, rowLinks, handRowLinks, configStatusFromFrame, holdStopping, rememberConsumedQueueId, reconcileSnapshotQueues, visibleNotificationThread, autoSpeaks, shouldClearSelectedUnread, unreadByHand, notificationOwner, notificationGroup, updateBot, withMascotMotion, withModelPick, patchCard, patchGroupCard, patchGroupMessage, openOnboardingCard, dismissOnboardingCard, holdOlderPatch, keepNewestScreenFrames, cachedTail, applyAnswerCard, applyReopenCard, claimCardAnswer, CACHED_TAIL_MESSAGES } from "./store-transforms";
import type { OptionCardData, Message, Group, Bot, InstanceInfo, ModelSelection, TaskResumePacket, AppState, StopHold, BotAnnouncement, Action, NotificationRoutingState, PeripheralSnapshotLoad, PendingDeltas } from "./store-types";

export type { MausColor } from "@/lib/mascot";
export type { RoutineRunCardData } from "../../shared/routine-run";
export type { OptionCardData, ConnectorCardData, SecretRequestCardData, Message, GroupDefaultResponder, Group, GroupTask, ModelSelection, Task, TaskResumePacket, TaskUsage, Bot, TerminalAttention, TerminalAttentionMap, ConfigStatus, ConfigStatusFrame, EngineInstall, RateLimitReport, InstanceInfo, AppSettingsSection, AppState, BotAnnouncement, Action, PeripheralSnapshotLoad } from "./store-types";
export { shownModelSelection, terminalAttentionKey, terminalAttentionForBot, terminalPanesForBot, terminalAttentionCount, configStatusFromFrame, visibleNotificationThread, autoSpeaks, shouldClearSelectedUnread, shownProfile } from "./store-transforms";

/** The visible conversation: walk parentId links from the active leaf back
 * to the root. Falls back to the flat list for pre-branching payloads. */
export function visibleMessages(bot: Pick<Bot, "messages" | "activeLeafId" | "hasMore">): Message[] {
  return withoutNotices(storedPath(bot));
}

function storedPath(bot: Pick<Bot, "messages" | "activeLeafId" | "hasMore">): Message[] {
  const leafId = bot.activeLeafId;
  if (!leafId) return bot.messages;
  const hasMore = Boolean(bot.hasMore);
  const cached = visibleCache.get(bot.messages);
  if (cached?.leafId === leafId && cached.hasMore === hasMore) return cached.visible;
  const path = walkVisible(bot.messages, leafId, hasMore);
  const visible = path.length === bot.messages.length && path.every((row, i) => row === bot.messages[i]) ? bot.messages : path;
  visibleCache.set(bot.messages, { leafId, hasMore, visible });
  return visible;
}

// Shared across callers, so nobody may mutate the returned array.
const visibleCache = new WeakMap<Message[], { leafId: string; hasMore: boolean; visible: Message[] }>();

/** visibleMessages for previews: a paged leaf not loaded yet falls back to the newest loaded row. */
export function previewMessages(bot: Pick<Bot, "messages" | "activeLeafId" | "hasMore">): Message[] {
  const visible = visibleMessages(bot);
  return visible.length ? visible : bot.messages.slice(-1);
}

const STOP_HOLD_MS = 10_000;

// a notify frame older than this never toasts: it is replayed backlog,
// not something that just happened
const NOTIFY_TOAST_MS = 2 * 60_000;

/** Buzz once for a settled bot reply in the chat on screen, never for imported history. */
export function buzzOnReply(
  frame: { threadId: string; imported?: boolean; replayed?: boolean; message?: CountedMessage },
  state: NotificationRoutingState & Pick<AppState, "selectedId">,
  pageVisible: boolean,
  buzz: () => void = hapticTick,
): void {
  if (!pageVisible || !isLiveArrival(frame)) return;
  if (frame.message?.role !== "bot" || !isReply(frame.message) || isShortVersion(frame.message)) return;
  if (visibleNotificationThread(state) === frame.threadId) buzz();
}

/** A waking page checks the target against the replay before trusting the chat it already shows. */
export function openNotificationTarget(
  dispatch: (action: Action) => void,
  target: NotificationTarget,
  state: NotificationRoutingState & Pick<AppState, "hydrated">,
  freshState = false,
  uncoveredThread?: string,
  onCurrent?: (fresh?: AppState) => void,
) {
  if (joinedRoomIdOf(target.threadId)) {
    if (uncoveredThread !== target.threadId) dispatch({ type: "select", id: target.threadId, reveal: true });
    return;
  }
  const owner = notificationOwner(state, target);
  const archive = owner && owner.threadId === uncoveredThread ? groupArchiveThread(owner.id) : undefined;
  if (archive === target.threadId) return;
  if (owner && (archive || uncoveredThread !== target.threadId)) dispatch({ type: "select", id: owner.id, reveal: true });
  if (!state.hydrated || (!freshState && (owner?.threadId === target.threadId || !owner?.tasks?.some(task => task.threadId === target.threadId)))) {
    dispatch({ type: "notificationSwitchPending", target, onCurrent });
    return;
  }
  if (owner) switchToNotificationThread(dispatch, target, state);
  onCurrent?.();
}

/** Opening the thread that is already active skips the whole-transcript switch. */
export function switchToNotificationThread(
  dispatch: (action: Action) => void,
  target: NotificationTarget,
  state: NotificationRoutingState,
) {
  const group = notificationGroup(state, target);
  if (group) {
    if (group.threadId !== target.threadId) {
      dispatch({ type: "switchGroupTask", groupId: group.id, threadId: target.threadId });
    }
    return;
  }
  const bot = state.bots.find((candidate) => candidate.id === target.botId);
  if (!bot || bot.threadId === target.threadId) return;
  const known = bot.tasks?.some((task) => task.threadId === target.threadId);
  if (known) dispatch({ type: "switchTask", botId: target.botId, threadId: target.threadId });
}

/** A motion is a one-shot beat. Left set, the selected bot's mascot never
 * rests, and its SVG animation repaints the window at display rate. */
export const MASCOT_MOTION_MS = 8000;

export function useMascotMotionExpiry(nonce: number | undefined, dispatch: (action: Action) => void) {
  useEffect(() => {
    if (nonce === undefined) return;
    const timer = setTimeout(() => dispatch({ type: "mascotMotionDone", nonce }), MASCOT_MOTION_MS);
    return () => clearTimeout(timer);
  }, [nonce, dispatch]);
}

function consumeFocus(state: AppState, threadId?: string): AppState {
  const focus = state.focusMessage;
  if (!focus || focus.consumed || (threadId !== undefined && focus.threadId !== threadId)) return state;
  return { ...state, focusMessage: { ...focus, consumed: true } };
}

// a late ping can lower the estimate while an earlier line in this chat is still on its way
function threadSendClock(state: AppState, threadId: string, messages?: readonly Message[]): number {
  let at = sendClock(messages);
  for (const send of state.acceptedSends[threadId] ?? []) {
    if (!send.after && !send.waited) at = Math.max(at, send.at ?? 0);
  }
  for (const send of state.pendingQueued[threadId] ?? []) {
    if (!send.waited && send.reason !== "sync") at = Math.max(at, send.at ?? 0);
  }
  return at;
}

// one sent time and send order per line, kept through Send now, so a reload draws it where it was drawn
type SendStamps = { sequences: Map<string, number>; times: Map<string, number> };

function reserveSend(stamps: SendStamps, threadId: string, at: number, knownSeq: number, seq: number | undefined, waited?: boolean) {
  const previousSeq = stamps.sequences.get(threadId) ?? 0;
  const sendSeq = seq ?? Math.max(knownSeq, previousSeq + 1);
  stamps.sequences.set(threadId, Math.max(sendSeq, previousSeq));
  if (!waited) stamps.times.set(threadId, Math.max(at, stamps.times.get(threadId) ?? 0));
  return { actedAt: at, sendSeq };
}

function stampSend(state: AppState, send: Extract<Action, { type: "send" }>, stamps: SendStamps, stream: TurnStreamState): typeof send {
  const bot = state.bots.find((candidate) => candidate.id === send.botId);
  const threadId = send.threadId ?? bot?.threadId ?? "";
  const messages = bot && bot.threadId === threadId ? visibleMessages(bot) : undefined;
  const held = send.queueId ? state.pendingQueued[threadId]?.find((entry) => entry.queueId === send.queueId) : undefined;
  const at = send.actedAt ?? held?.at ?? Math.max(threadSendClock(state, threadId, messages), stamps.times.get(threadId) ?? 0);
  const knownSeq = nextSendSeq(bot?.threadId === threadId ? bot.messages : undefined, state.acceptedSends[threadId], state.pendingQueued[threadId]);
  // null means "first line of the chat", so an unloaded transcript sends no anchor and falls back to time order
  const seen = !messages || (bot?.hasMore && !messages.length) ? undefined : sendAnchor(messages, stream, threadId, send.after);
  const anchor = send.catchingUp && !streamAnchor(seen) ? undefined : seen;
  return {
    ...send,
    posting: true,
    ...reserveSend(stamps, threadId, at, knownSeq, send.sendSeq ?? held?.sendSeq, send.after || held?.waited || held?.reason === "sync"),
    sentAfterId: send.sentAfterId !== undefined ? send.sentAfterId : held ? held.sentAfterId : anchor,
  };
}

function stampGroupSend(state: AppState, send: Extract<Action, { type: "sendGroup" }>, stamps: SendStamps, stream: TurnStreamState): typeof send {
  const group = state.groups.find((candidate) => candidate.id === send.groupId);
  const threadId = send.threadId ?? group?.threadId ?? "";
  const releasingHold = send.waited && group && !group.hosted;
  const messages = group?.threadId === threadId ? group.messages : undefined;
  const at = (releasingHold ? undefined : send.actedAt) ?? Math.max(threadSendClock(state, threadId, messages), stamps.times.get(threadId) ?? 0);
  const waited = releasingHold ? undefined : send.waited;
  const seen = group?.hosted ? undefined : !releasingHold && send.sentAfterId !== undefined ? send.sentAfterId : sendAnchor(messages ?? [], stream, threadId);
  const responder = send.joiningBotId ? { kind: "member" as const, botId: send.joiningBotId } : send.responder;
  return {
    ...send,
    ...reserveSend(stamps, threadId, at, nextSendSeq(messages, state.acceptedSends[threadId]), send.sendSeq, waited),
    waited,
    responder: group?.dm ? undefined : responder ?? (send.resend || send.cardId || send.questionId || send.pickOf ? undefined : group?.defaultResponder),
    // the list on screen now: by the time the line arrives, another one may offer the same words
    pickOf: send.pickOf ?? (send.resend || send.waited || send.cardId || send.questionId || send.replyToId ? undefined : pickedList(withAcceptedMessages(messages ?? [], state.acceptedSends[threadId]), send.text, Boolean(send.mentionIds?.length))?.id),
    sentAfterId: send.catchingUp && !streamAnchor(seen) ? undefined : seen,
  };
}

function freshMessagePage(messages: Message[], hasMore?: boolean, pageHead?: string, pageLines?: string[]) {
  return { messages, hasMore, pageHead, pageLines };
}

function snapshotPage(state: AppState, chat: Bot | Group, messages: Message[], keepThread?: string, live?: boolean) {
  if (live) return freshMessagePage(messages, chat.hasMore, chat.pageHead, "pageLines" in chat ? chat.pageLines : undefined);
  const held = chat.hasMore && chat.threadId === keepThread
    ? [...state.bots, ...state.groups].find(before => before.threadId === keepThread)
    : undefined;
  const overlap = held?.messages.findIndex(row => row.id === messages[0]?.id) ?? -1;
  if (!held || overlap <= 0) return freshMessagePage(messages, chat.hasMore);
  const latest = new Map(messages.map(row => [row.id, row]));
  const earlier = held.messages.slice(0, overlap).map(row => latest.get(row.id) ?? row);
  const saved = new Set(earlier.map(row => row.id));
  const pageLines = messages.filter(row => saved.has(row.id)).map(row => row.id);
  return freshMessagePage([...earlier, ...messages.filter(row => !saved.has(row.id))], held.hasMore, messages[0]?.id, pageLines.length ? pageLines : undefined);
}

function leaveThread(state: AppState, threadId: string): AppState {
  return dropOlderPatches(consumeFocus(state, threadId), threadId);
}

function dropOlderPatches(state: AppState, threadId: string): AppState {
  if (!state.olderPatches[threadId]) return state;
  const olderPatches = { ...state.olderPatches };
  delete olderPatches[threadId];
  return { ...state, olderPatches };
}
/** The open chat's page ahead of the list: a reader further up is brought back to the line they were on. */
function openPageAhead(state: AppState, threadId: string): AppState {
  return { ...dropOlderPatches(state, threadId), pagesAhead: state.pagesAhead + 1 };
}

function setPreSwitchMessageIds(state: AppState, botId: string, ids?: ReadonlySet<string>): AppState {
  if (!ids && !state.preSwitchMessageIds[botId]) return state;
  const preSwitchMessageIds = { ...state.preSwitchMessageIds };
  if (ids) preSwitchMessageIds[botId] = ids;
  else delete preSwitchMessageIds[botId];
  return { ...state, preSwitchMessageIds };
}

function openedTaskPage(state: AppState, key: string, switchedThread: boolean, taskResponse = false): AppState {
  // HTTP can replace the old rows before the stream delivers its copy of the opening page.
  const pending = taskResponse && (switchedThread || state.preSwitchMessageIds[key]);
  return setPreSwitchMessageIds(state, key, pending ? new Set() : undefined);
}

function rememberBranch(state: AppState, botId: string): AppState {
  const generation = state.taskSwitches[botId]?.generation;
  return generation === undefined ? state : { ...state, branchChoices: { ...state.branchChoices, [botId]: generation } };
}

// Only answers received ahead of the stream can extend a version selected by a thread frame.
const pendingAnswer = Symbol("pendingAnswer");

function followPendingAnswers(messages: Message[], leafId: string): string {
  const children = new Map<string, string>();
  for (const row of messages) {
    if (pendingAnswer in row && row.parentId) children.set(row.parentId, row.id);
  }
  while (children.has(leafId)) {
    const child = children.get(leafId)!;
    children.delete(leafId);
    leafId = child;
  }
  return leafId;
}

function mergeOpenPage(state: AppState, chat: Bot | Group, snapshot: Message[], hasMore?: boolean, preSwitchIds?: ReadonlySet<string>, taskResponse = false, newestOnly = false) {
  // A repeated opening page can have older pages above it and live arrivals below it.
  const held = preSwitchIds ? chat.messages.filter((message) => !preSwitchIds.has(message.id)) : chat.messages;
  const live = new Map(held.map((message) => [message.id, message]));
  const ids = new Set(snapshot.map((message) => message.id));
  const first = snapshot[0], last = snapshot.at(-1);
  const start = hasMore ? held.findIndex(message => message.id === first?.id) : 0;
  // rows read further up before a long sleep may have been corrected since: scrolling up asks for them again
  const overlap = newestOnly ? 0 : start < 0 ? held.findIndex(message => message.id === first?.parentId) + 1 : start;
  const earlier = held.slice(0, overlap);
  const saved = new Set(earlier.map(message => message.id));
  // A complete stream frame replaces the tail. A switch response can trail a live reply.
  const end = held.findIndex(message => message.id === last?.id);
  const next = end >= 0 ? end + 1 : last ? held.findIndex(message => message.parentId === last.id) : -1;
  const arrived = preSwitchIds && !overlap && !snapshot.some(message => live.has(message.id));
  let later = arrived || (!last && taskResponse) ? held
    : next >= 0 && (hasMore || taskResponse || preSwitchIds) ? held.slice(Math.max(overlap, next)) : [];
  // A reply can reach the window before the page that brings its parent.
  if (last && end < 0 && next >= 0 && !hasMore && !taskResponse && !preSwitchIds) {
    const parents = new Set([last.id]);
    for (const message of held.slice(next)) {
      if (!message.parentId || !parents.has(message.parentId)) continue;
      parents.add(message.id);
      later.push(message);
    }
  }
  const edits = state.olderPatches[chat.threadId];
  const messages = [
    ...earlier,
    ...snapshot.filter(message => !saved.has(message.id)).map(message => {
      const edit = edits?.[message.id];
      if (preSwitchIds) return live.get(message.id) ?? edit ?? message;
      return taskResponse || edit ? live.get(message.id) ?? message : message;
    }),
    ...later.filter(message => !ids.has(message.id)),
  ];
  const pageHead = !preSwitchIds && chat.pageHead && messages.some(message => message.id === chat.pageHead) ? chat.pageHead : undefined;
  return freshMessagePage(messages, !preSwitchIds && overlap > 0 ? chat.hasMore : hasMore, pageHead, pageHead && "pageLines" in chat ? chat.pageLines : undefined);
}

function mergeTaskPage(
  state: AppState, bot: Bot, snapshot: Message[], frame: BotAnnouncement,
  preSwitchIds?: ReadonlySet<string>, choseBranchSince = false,
) {
  const page = mergeOpenPage(state, bot, snapshot, frame.hasMore, preSwitchIds, true);
  const messages = settledRows(page.messages, bot.activeLeafId);
  const liveLeaf = messages.find((message) => message.id === bot.activeLeafId);
  const snapshotLeaf = messages.find((message) => message.id === frame.activeLeafId);
  const keepLiveLeaf = Boolean(
    (choseBranchSince && bot.activeLeafId) ||
    liveLeaf && (
      !snapshotLeaf ||
      messageIsAncestor(messages, liveLeaf.id, snapshotLeaf.id) ||
      (!messageIsAncestor(messages, snapshotLeaf.id, liveLeaf.id) && liveLeaf.at >= snapshotLeaf.at)
    ),
  );
  return {
    ...page, messages,
    workerPermissions: keepLiveLeaf && choseBranchSince ? bot.workerPermissions : frame.workerPermissions,
    workerStatusLater: undefined,
    activeLeafId: keepLiveLeaf ? bot.activeLeafId : frame.activeLeafId,
  };
}

// Fold one loaded page into the worker state saved alongside the 50-row
// reload cache. Ordinary appends leave this projection alone, even when the
// event that settled a request is now hundreds of rows off screen.
function workerEvent(message: Message) {
  return message.kind === "launch" || !!message.workerPermission || (message.kind === "note" && !!message.text?.startsWith("[pane "));
}

function withWorkerProjection<T extends Bot | Group>(chat: T, replacement?: Message): T {
  const tail = chat.messages.slice(-WORKER_STATUS_LIMIT);
  if (!replacement && !tail.some(workerEvent)) return chat;
  const leaf = "activeLeafId" in chat && chat.activeLeafId;
  const branch = leaf ? walkVisible(tail, leaf, true) : tail;
  if (!replacement && !branch.length) return chat;
  const older = replacement
    ? [...(chat.workerPermissions ?? []).filter(m => m.id !== replacement.id), replacement]
    : chat.workerPermissions;
  const settled = new Set<string>();
  const next = { ...chat, workerPermissions: workerProjection(branch, older, settled) };
  // The page keeps a request that a launch above it has settled.
  if (replacement?.workerActivity?.open === false) next.messages = chat.messages.map(m => settled.has(m.id) ? { ...m, workerPermissionSettled: true } : m);
  return next;
}

/** From where on a group's rows miss none: the first loaded one on the way to the end, below the last that `moved` here from above, maybe with more beside it. */
function wayTop(rows: Message[], moved: string[] = []): number {
  let top = rows.length - 1;
  let up = rows[top]?.id;
  for (let index = top; index >= 0 && !moved.includes(rows[index].id); index--) if (rows[index].id === up) {
    top = index;
    up = rows[index].parentId ?? "";
  }
  return top;
}

/** A group with its rows in place; those still waiting for theirs stay in olderPatches. */
function placedRoom(state: AppState, group: Group | undefined, head?: string, line?: Message, cut = head !== undefined && head !== line?.id): AppState {
  if (!group || group.hosted) return state;
  const held = state.olderPatches[group.threadId];
  // the first row moved below one that is not here: an older page on its way ends above its old place
  const rows = line && group.hasMore && group.messages[1] && group.messages[0].id === line.id && !held?.[line.parentId ?? ""] ? group.messages.slice(1) : group.messages;
  const { messages, waiting } = roomRows({ ...group, messages: rows }, { ...held, ...(line && { [line.id]: line }) }, head);
  // a line that waited here comes along with the moved one above it, maybe without all of its own
  const moved = messages.reduce((ids, row) => (ids && held?.[row.id] && ids.includes(row.parentId ?? "") ? [...ids, row.id] : ids), group.moved);
  const top = cut && group.hasMore ? wayTop(messages, moved) : 0;
  // only a sync that moved rows, a page read before that, or an end in another branch leaves a gap above it
  const hole = top && (group.moved || messages[top] !== group.messages[wayTop(group.messages)]) ? top : 0;
  return {
    ...state, olderPatches: { ...state.olderPatches, [group.threadId]: { ...waiting, ...Object.fromEntries(messages.slice(0, hole).map((row) => [row.id, row])) } },
    groups: state.groups.map((g) => (g.id === group.id ? withWorkerProjection({ ...group, messages: messages.slice(hole), moved: cut ? undefined : moved ?? (line && waiting[line.id] && messages.some((row) => row.parentId === line.parentId) ? [] : undefined) }) : g)),
  };
}

// A long chat's worker status can follow the chat list; until then the chat keeps what it showed.
function keepWorkerStatus<T extends Bot | Group>(chats: T[], next: T): T {
  if (!next.workerStatusLater) return next;
  const prior = chats.find((chat) => chat.id === next.id);
  return prior?.threadId === next.threadId ? { ...next, workerPermissions: prior.workerPermissions } : next;
}

function patchMessage<T extends Bot | Group>(chat: T, message: Message): T {
  const messages = chat.messages.map(m => m.id === message.id ? message : m.workerLaunch?.id === message.id ? { ...m, workerLaunch: message } : m);
  handRowLinks(chat.messages, messages);
  const projected = chat.workerPermissions?.some(m => m.id === message.id);
  const earlierRequests = chat.earlierRequests?.map(row => row.id === message.id ? message : row);
  const next = { ...chat, messages, earlierRequests };
  // The page starts after this launch, and its pane opened or closed.
  const above = message.kind === "launch" && !messages.some(m => m.id === message.id);
  if (projected || above) return withWorkerProjection(next, message);
  return workerEvent(message) ? withWorkerProjection(next) : next;
}

const taskPackets = ({ bots, groups }: Pick<AppState, "bots" | "groups">) => [
  ...bots.flatMap((bot) => (bot.tasks ?? []).map((task) => task.taskState)),
  ...groups.flatMap((group) => [group.taskState, ...(group.tasks ?? []).map((task) => task.taskState)]),
];

/** The waiting lines shown here with the PC's words, and the ones this window has not seen. */
function withWaiting(state: AppState, threadId: string, told: AppState["pendingQueued"][string]) {
  const held = state.pendingQueued[threadId] ?? [];
  const fresh = told.filter((entry) => !state.consumedQueueIds[entry.queueId] && !held.some((shown) => shown.queueId === entry.queueId));
  return [...held.map((shown) => {
    const { text, pasted } = told.find((entry) => entry.queueId === shown.queueId) ?? shown;
    return { ...shown, text, pasted };
  }), ...fresh]
    .sort((a, b) => a.sendSeq && b.sendSeq ? a.sendSeq - b.sendSeq : 0);
}

function readChat(chat: Bot | Group) {
  const group = "memberIds" in chat;
  const at = previewMessages(chat).findLast(isReply)?.at;
  const readAt = at !== undefined && at <= Date.now() && at > (chat.readAt ?? -Infinity) && (group || !unreadByHand(chat)) ? at : undefined;
  api(`/api/${group ? "groups" : "bots"}/${chat.id}`, { method: "PATCH", body: JSON.stringify({ unread: false, readAt }) }).catch(() => {});
}

function keepNewerUnread(chat: Bot | Group | undefined, patch: { threadId?: string; readAt?: number; unread?: boolean }) {
  if (!chat || patch.threadId !== chat.threadId || patch.unread !== false || patch.readAt === undefined) return;
  if (patch.readAt < (chat.readAt ?? -Infinity)) {
    patch.readAt = chat.readAt;
    patch.unread = chat.unread;
  } else if (chat.unread && (previewMessages(chat).findLast(isReply)?.at ?? -Infinity) > patch.readAt) {
    patch.unread = true;
  }
}

export function hasChat({ bots, groups }: Pick<AppState, "bots" | "groups">, id: string) {
  return bots.some((b) => b.id === id) || groups.some((g) => g.id === id) || joinedRoomIdOf(id) !== null || isForumSelection(id);
}

function leftTask(before: AppState, after: AppState, id: string, threadId: string) {
  const find = (state: AppState) => state.bots.find(b => b.id === id) ?? state.groups.find(g => g.id === id);
  const was = find(before);
  const now = find(after);
  if (!now || now.threadId === threadId) return !now;
  const listed = (chat: Bot | Group | undefined) => chat?.tasks?.some(t => t.threadId === threadId);
  return was?.threadId === threadId || (listed(was) && listed(now) === false);
}

export function reducer(state: AppState, action: Action): AppState {
  const next = reduceAction(state, action);
  if (next.bots === state.bots) return next;
  // The stream can open and leave a task before the original POST answers.
  const id = action.type === "botPatched" || action.type === "taskSwitched" ? action.bot.id : action.type === "deleteBot" ? action.botId : null;
  if (id ? !state.taskSwitches[id] : action.type !== "hydrate") return next;
  const ids = id ? [id] : Object.keys(state.taskSwitches);
  const left = ids.filter(key => leftTask(state, next, key, state.taskSwitches[key]!.threadId));
  if (!left.length) return next;
  const taskSwitches = { ...next.taskSwitches };
  for (const key of left) delete taskSwitches[key];
  return { ...next, taskSwitches };
}

function reduceAction(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "hydrate": {
      const selectedId =
        state.selectedId && (action.botsUnreadable || hasChat(action, state.selectedId))
          ? state.selectedId
          : preferredStartupSelectionId(action.bots, action.groups, action.sidebarOrder);
      const pendingQueued: AppState["pendingQueued"] = {};
      // a PC that cannot read its bots leaves their waiting lines out of the list
      const listed = action.botsUnreadable ? undefined : action.queued;
      for (const threadId of Object.keys({ ...state.pendingQueued, ...action.queued })) {
        const told = action.queued?.[threadId] ?? [];
        const waiting = withWaiting(state, threadId, told)
          .filter(({ queueId }) => !listed || !action.heldAtAsk?.has(queueId) || told.some((entry) => entry.queueId === queueId));
        if (waiting.length) pendingQueued[threadId] = waiting;
      }
      const hydrated = reconcileSnapshotQueues(
        {
          ...state,
          bots: action.bots.map((b) => (b.messages ? withWorkerProjection({ ...keepWorkerStatus(state.bots, b), ...snapshotPage(state, b, keepNewestScreenFrames(b.messages), action.keepThread, action.live?.(b.threadId)) }) : b)),
          groups: action.groups.map((g) => withWorkerProjection({ ...withGroupResponder(keepWorkerStatus(state.groups, g)), ...snapshotPage(state, g, g.messages, action.keepThread, action.live?.(g.threadId)) })),
          preSwitchMessageIds: {},
          olderPatches: Object.fromEntries(Object.entries(state.olderPatches).filter(([threadId]) => action.live?.(threadId))),
          pendingQueued,
          snapshots: state.snapshots + 1,
          terminalAttention: Object.fromEntries(
            Object.entries(state.terminalAttention).filter(([, attention]) => action.bots.some((bot) => bot.id === attention.botId)),
          ),
          selectedId,
        },
        [...action.bots, ...action.groups],
      );
      const acceptedSends = dropIdleAcceptedThinking(
        dropIdleAcceptedThinking(hydrated.acceptedSends, hydrated.bots),
        hydrated.groups,
      );
      return {
        ...holdStopping({ ...hydrated, bots: applyOptimisticBusy(hydrated.bots, acceptedSends) }, action.bots),
        hydrated: true,
        botsUnreadable: Boolean(action.botsUnreadable),
        createdSections: action.createdSections ?? [],
        acceptedSends,
        dismissedTaskRecovery: {
          ...hydrated.dismissedTaskRecovery,
          ...completedReopenDismissals(taskPackets(hydrated)),
        },
      };
    }
    case "createdSections":
      return { ...state, createdSections: action.names };
    case "olderMessages": {
      const focus = state.focusMessage;
      if (action.focusNonce !== undefined && (focus?.nonce !== action.focusNonce || focus.consumed || focus.threadId !== action.threadId)) return state;
      // A cursor that is no longer the head means a snapshot replaced this
      // list mid-request; prepending would leave a hole.
      const patches = state.olderPatches[action.threadId] ?? {};
      let landed = false;
      const prepend = <T extends Bot | Group>(conversation: T): T => {
        if (conversation.threadId !== action.threadId || conversation.messages[0]?.id !== action.before) return conversation;
        landed = true;
        const held = new Map(conversation.messages.map((message) => [message.id, message]));
        const pageHead = conversation.pageHead && held.has(conversation.pageHead) ? conversation.pageHead : action.before;
        const newer = (message: Message) => !held.has(message.id);
        const patched = (message: Message) => patches[message.id] ?? message;
        if (!("activeLeafId" in conversation)) return { ...conversation, messages: [...action.messages.filter(newer).map(patched), ...conversation.messages], hasMore: action.hasMore, pageHead };
        const messages = withOlderRows(conversation, action, patched);
        const lines = new Set(conversation.pageLines);
        const moved = new Set(action.messages.filter(row => held.has(row.id)).map(row => row.id));
        if (moved.size) {
          const head = conversation.messages.findIndex(row => row.id === pageHead);
          for (const row of conversation.messages.slice(head)) if (moved.has(row.id)) lines.add(row.id);
        }
        return { ...conversation, messages, hasMore: action.hasMore, pageHead, pageLines: lines.size ? [...lines] : undefined };
      };
      const bots = state.bots.map(prepend);
      const groups = state.groups.map(prepend);
      if (!landed) return state;
      const page = new Set([...action.messages, ...action.lines ?? []].map((message) => message.id));
      const olderPatches = { ...state.olderPatches, [action.threadId]: Object.fromEntries(Object.entries(patches).filter(([id]) => !page.has(id))) };
      const moved = action.messages.some((row) => patches[row.id] && patches[row.id].parentId !== row.parentId);
      const group = groups.find((g) => g.threadId === action.threadId && g.messages.every((row) => row.parentId !== undefined));
      return placedRoom({ ...state, bots, groups, olderPatches }, group && moved ? { ...group, moved: group.moved ?? [] } : group, undefined, undefined, moved);
    }
    case "routinesHydrated":
      return { ...state, routines: action.routines, routineRuns: action.runs };
    case "routinePatched": {
      const exists = state.routines.some((routine) => routine.id === action.routine.id);
      return {
        ...state,
        routines: exists
          ? state.routines.map((routine) => (routine.id === action.routine.id ? action.routine : routine))
          : [action.routine, ...state.routines],
      };
    }
    case "routineDeleted":
      return { ...state, routines: state.routines.filter((routine) => routine.id !== action.routineId) };
    case "routineRunPatched": {
      const exists = state.routineRuns.some((run) => run.id === action.run.id);
      const runs = exists
        ? state.routineRuns.map((run) => (run.id === action.run.id ? action.run : run))
        : [action.run, ...state.routineRuns];
      return { ...state, routineRuns: runs.sort((a, b) => b.scheduledFor - a.scheduledFor) };
    }
    case "routineRunSeen":
      return state.routineRuns.some((run) => run.id === action.runId && !run.seenAt)
        ? { ...state, routineRuns: state.routineRuns.map((run) => (run.id === action.runId && !run.seenAt ? { ...run, seenAt: action.seenAt } : run)) }
        : state;
    case "groupPatched": {
      const { messages, hasMore, pageHead: _pageHead, ...patch } = action.group;
      if (action.opening && patch.threadId) state = openPageAhead(state, patch.threadId);
      const before = state.groups.find((g) => g.id === patch.id);
      keepNewerUnread(before, patch);
      // a failed edit's rollback can land after the room was deleted; only a full frame adds one
      if (!before && !(patch.threadId && patch.memberIds)) return state;
      const switchedThread = typeof patch.threadId === "string" && patch.threadId !== before?.threadId;
      const key = `group:${patch.id}`;
      // The stream sends the same page before the switch reply. Later sync changes win.
      if (action.taskResponse && (!before || before.hosted || (!switchedThread && !state.preSwitchMessageIds[key]) ||
        (before.tasks && !before.tasks.some(task => task.threadId === patch.threadId)))) return state;
      if (switchedThread || messages) {
        patch.earlierRequests = action.group.earlierRequests;
        patch.workerPermissions = action.group.workerPermissions;
        patch.workerStatusLater = undefined;
      }
      const page = messages ? (before && !switchedThread
        ? mergeOpenPage(state, before, messages, hasMore, state.preSwitchMessageIds[key], action.taskResponse, action.opening && action.keepThread !== before.threadId)
        : freshMessagePage(messages, hasMore)) : switchedThread ? freshMessagePage([]) : undefined;
      if (messages) state = openedTaskPage(state, key, switchedThread, action.taskResponse);
      else if (switchedThread && before) state = setPreSwitchMessageIds(state, key, new Set(before.messages.map(message => message.id)));
      const record = action.opening && before ? withGroupResponder({ moved: before.moved, earlierReplies: before.earlierReplies, ...patch } as Group) : undefined;
      const groups = before
        ? state.groups.map((g) => g.id !== patch.id ? g : page ? withWorkerProjection({ ...(record ?? { ...g, ...patch }), ...page }) : { ...g, ...patch })
        : [withWorkerProjection({ ...withGroupResponder(patch as Group), ...(page ?? freshMessagePage([], hasMore)) }), ...state.groups];
      const patchedGroup = groups.find((group) => group.id === patch.id);
      if (before && before.threadId !== patchedGroup?.threadId) state = leaveThread(state, before.threadId);
      // a turn that fails before any member starts ends without a busyBotId frame
      const settled = Boolean(before?.working) && patchedGroup?.working === false;
      const acceptedSends =
        patchedGroup && (patchedGroup.busyBotId || settled)
          ? clearAcceptedThinking(state.acceptedSends, patchedGroup.threadId)
          : state.acceptedSends;
      return { ...state, groups, acceptedSends };
    }
    case "groupDeleted": {
      state = setPreSwitchMessageIds(state, `group:${action.groupId}`);
      const groups = state.groups.filter((g) => g.id !== action.groupId);
      if (state.selectedId !== action.groupId) return { ...state, groups };
      return { ...reducer(state, { type: "toggleSettings", open: false }), groups, selectedId: state.bots.find((b) => !b.hidden)?.id ?? state.bots[0]?.id ?? "" };
    }
    case "instances": {
      const instances = usageInstances(state.instances, action.instances, action.preserveRateLimits);
      return instances === state.instances ? state : { ...state, instances };
    }
    case "rateLimits": {
      const instances = heldRows(state.instances, state.instances.map((instance) => usageReport(instance, action)));
      return instances === state.instances ? state : { ...state, instances };
    }
    case "configStatus": {
      const { feature } = action;
      const config = feature && state.config
        ? { ...state.config, features: { ...state.config.features, [feature]: action.config.features?.[feature] } }
        : action.config;
      return sameAnswer(state.config, config) ? state : { ...state, config };
    }
    case "select": {
      if (state.hydrated && action.id && !hasChat(state, action.id)) return state;
      const opening = state.taskSwitches[action.id];
      if (opening && action.searchLanding && opening.threadId !== action.searchLanding.threadId) {
        const taskSwitches = { ...state.taskSwitches };
        delete taskSwitches[action.id];
        state = { ...state, taskSwitches };
      }
      const covered = !routineChatOnScreen(state);
      if (action.reveal) state = { ...state, ...appSettingsNavigation(state, { open: false }), pluginsOpen: false, createBotOpen: false, revealed: state.revealed + 1 };
      // the slot's panels belong to the chat being left, and so does a jump still loading there: a fresh phone page would replay it
      if (action.id !== state.selectedId) {
        state = reducer(reducer(state, { type: "toggleSettings", open: false }), { type: "toggleInspector", open: false });
        state = consumeFocus(state);
      }
      if (state.groups.some((g) => g.id === action.id)) {
        const groups = covered ? state.groups : heldRows(state.groups, state.groups.map((g) => (g.id === action.id && g.unread ? { ...g, unread: false } : g)));
        return groups === state.groups && action.id === state.selectedId ? state : { ...state, selectedId: action.id, groups };
      }
      const selected = withMascotMotion({ ...state, selectedId: action.id }, action.id, "switch");
      return covered ? selected : updateBot(selected, action.id, (b) =>
        !b.unread || unseenWakeChat(state.routineRuns, b) ? b : { ...b, unread: false });
    }
    // optimistic card settle; the server's message.patch confirms it later
    case "answerCard":
      return applyAnswerCard(state, action);
    case "reopenCard":
      return applyReopenCard(state, action);
    case "dismissCard":
      return patchCard(state, action.botId, action.messageId, { dismissed: true });
    case "answerGroupCard":
      return state;
    case "dismissGroupCard":
      return patchGroupCard(state, action.groupId, action.messageId, { dismissed: true });
    case "decideRequest":
      return state; // the server's request.resolved patch settles the card
    case "botAdded": {
      const activate = action.activate !== false;
      return withMascotMotion({
        ...setPreSwitchMessageIds(state, action.bot.id),
        // An HTTP create/import response and its SSE broadcast can race. Fold
        // both paths without ever showing the same bot twice.
        bots: [withWorkerProjection({ ...action.bot, ...freshMessagePage(action.bot.messages, action.bot.hasMore) }), ...state.bots.filter((bot) => bot.id !== action.bot.id)],
        selectedId: activate ? action.bot.id : state.selectedId,
        createBotOpen: false,
        composerFocusBotId: activate && action.focusComposer ? action.bot.id : state.composerFocusBotId,
      }, action.bot.id, "arrive");
    }
    case "focusComposer":
      return { ...state, composerFocusBotId: action.botId };
    case "composerFocused":
      return state.composerFocusBotId === action.botId ? { ...state, composerFocusBotId: null } : state;
    case "deleteBot": {
      const bots = state.bots.filter((b) => b.id !== action.botId);
      const selectedId =
        state.selectedId === action.botId ? (bots.find((b) => !b.hidden)?.id ?? bots[0]?.id ?? "") : state.selectedId;
      const terminalAttention = Object.fromEntries(
        Object.entries(state.terminalAttention).filter(([, attention]) => attention.botId !== action.botId),
      );
      return { ...setPreSwitchMessageIds(state, action.botId), bots, selectedId, terminalAttention };
    }
    case "reorderBots": {
      const rank = new Map(action.botIds.map((id, index) => [id, index]));
      // A bot the list does not name is newer than it: creates land on top.
      const bots = [...state.bots].sort((a, b) => (rank.get(a.id) ?? -1) - (rank.get(b.id) ?? -1));
      return { ...state, bots };
    }
    case "reorderGroups": {
      const rank = new Map(action.groupIds.map((id, index) => [id, index]));
      // A group the list does not name is newer than it: creates land on top.
      const groups = [...state.groups].sort((a, b) => (rank.get(a.id) ?? -1) - (rank.get(b.id) ?? -1));
      return { ...state, groups };
    }
    case "markUnread":
      return updateBot(withMascotMotion(state, action.botId, "surprise"), action.botId, (b) => ({
        ...b,
        ...markUnreadPatch(previewMessages(b)),
        readThrough: undefined,
      }));
    case "markTerminalAttention": {
      const key = terminalAttentionKey(action.botId, action.sessionId);
      if (state.terminalAttention[key]) return state;
      return {
        ...state,
        terminalAttention: {
          ...state.terminalAttention,
          [key]: {
            botId: action.botId,
            sessionId: action.sessionId,
            reason: action.reason,
            receivedAt: action.receivedAt,
          },
        },
      };
    }
    case "ackTerminalAttention": {
      const key = terminalAttentionKey(action.botId, action.sessionId);
      if (!state.terminalAttention[key]) return state;
      const terminalAttention = { ...state.terminalAttention };
      delete terminalAttention[key];
      return { ...state, terminalAttention };
    }
    case "setTerminalPanes":
      return !state.terminalThreadsPartial && sameAnswer([state.terminalPanes, state.terminalThreads], [action.panes, action.threads]) ? state
        : { ...state, terminalPanes: action.panes, terminalThreads: action.threads, terminalThreadsPartial: false };
    case "setBotTerminalPanes": {
      const threads = state.terminalThreads;
      const partial = !threads || state.terminalThreadsPartial;
      const bot = state.bots.find((b) => b.id === action.botId);
      const held = (bot && terminalPanesForBot(threads, bot)) ?? threads?.[action.botId] ?? [];
      // The host does not say which panes work for a group.
      const own = new Set([...held.map((pane) => pane.sessionId), ...action.launched]);
      const grouped = new Set(partial ? state.groups.flatMap((group) => [...group.messages, ...(group.workerPermissions ?? [])]).flatMap((row) => row.kind === "launch" ? parseWorkerLaunch(row).sessionId ?? [] : []) : []);
      const panes = action.panes.filter(({ sessionId }) => partial ? !grouped.has(sessionId) : own.has(sessionId));
      return threads && sameAnswer(held, panes) ? state : { ...state, terminalThreads: { ...threads, [action.botId]: panes }, terminalThreadsPartial: partial };
    }
    case "folderSaved":
      return updateBot(state, action.botId, (bot) => {
        if (bot.cwd !== action.before || bot.cwd === action.cwd) return bot;
        const tasks = bot.tasks?.map((task) => task.cwd === undefined ? task : { ...task, cwd: undefined });
        return { ...bot, cwd: action.cwd, tasks };
      });
    case "botPatched": {
      const { messages, hasMore, pageHead: _pageHead, pageLines: _pageLines, ...patch } = action.bot;
      if (action.opening && patch.threadId) state = openPageAhead(state, patch.threadId);
      const before = state.bots.find((b) => b.id === patch.id);
      keepNewerUnread(before, patch);
      // Bot frames are complete except for their transcript. An unknown one
      // was created by another client (the phone, another app window, or a
      // team import), so add it now; the following message frames will fill
      // its greeting without waiting for a full-page hydration.
      if (!before) {
        // the answer to an edit of a bot deleted meanwhile
        if (!patch.threadId) return state;
        const added = {
          ...state,
          bots: [withWorkerProjection({ ...patch, ...freshMessagePage(messages ?? [], hasMore) }), ...state.bots],
        };
        return reconcileSnapshotQueues(added, [action.bot]);
      }
      const switchedThread = typeof action.bot.threadId === "string" && action.bot.threadId !== before.threadId;
      if (before.unreadFromId && !patch.unreadFromId) patch.unreadFromId = undefined;
      if (before.unreadAfterId !== undefined && patch.unreadAfterId === undefined) patch.unreadAfterId = undefined;
      if (switchedThread || messages) patch.earlierRequests = action.bot.earlierRequests;
      if (switchedThread) {
        state = leaveThread(state, before.threadId);
        patch.workerPermissions = action.bot.workerPermissions;
        patch.workerStatusLater = undefined;
      }
      const kind = action.opening ? null :
        action.bot.unread && !before?.unread
          ? "surprise"
          : action.bot.busy === true && !before?.busy
            ? "working"
            : action.bot.busy === false &&
                before?.busy &&
                !hasAcceptedThinking(state.acceptedSends[before.threadId])
              ? "celebrate"
              : null;
      const animated = kind ? withMascotMotion(state, action.bot.id, kind) : state;
      const next = action.bot.chiefOfStaff
        ? {
            ...animated,
            bots: animated.bots.map((b) =>
              b.id === action.bot.id || (b.section?.trim() || "") !== ((action.bot.section ?? before.section)?.trim() || "")
                ? b
                : { ...b, chiefOfStaff: false },
            ),
          }
        : animated;
      const preSwitchIds = next.preSwitchMessageIds[patch.id];
      const snapshot = Array.isArray(messages) ? messages : undefined;
      const page = snapshot ? (switchedThread || action.history && preSwitchIds
        ? freshMessagePage(snapshot, hasMore)
        : preSwitchIds ? mergeTaskPage(next, before, snapshot, action.bot, preSwitchIds)
        : (action.history || hasMore !== undefined) && mergeOpenPage(next, before, snapshot, hasMore, undefined, false, action.opening && action.keepThread !== before.threadId)) : switchedThread ? freshMessagePage([]) : undefined;
      let tracked = next;
      if (snapshot) tracked = setPreSwitchMessageIds(next, patch.id);
      else if (switchedThread) {
        // Live lines can beat the new page. Only those belong in the new box's transcript.
        tracked = setPreSwitchMessageIds(next, patch.id, new Set(before.messages.map((message) => message.id)));
      }
      const patched = updateBot(tracked, patch.id, (b) => {
        if (page) return withWorkerProjection({ ...(action.opening ? { earlierReplies: b.earlierReplies } : b), ...patch, ...page });
        const chat = sameAnswer({ ...b, messages: 0 }, { ...b, ...patch, messages: 0 }) ? b : { ...b, ...patch };
        // A sync batch that only moved rows ends with a bot frame and no thread frame.
        const rows = settledRows(chat.messages, chat.activeLeafId, true);
        return rows === chat.messages ? chat : { ...chat, messages: rows };
      });
      const reconciled = page ? reconcileSnapshotQueues(patched, [action.bot]) : patched;
      const patchedThread =
        typeof action.bot.threadId === "string" ? action.bot.threadId : before.threadId;
      let acceptedSends = reconciled.acceptedSends;
      if (action.bot.busy === true) {
        acceptedSends = clearAcceptedThinking(acceptedSends, patchedThread, action.opening);
        if (patchedThread !== before.threadId) {
          acceptedSends = clearAcceptedThinking(acceptedSends, before.threadId);
        }
      }
      const bots = heldRows(reconciled.bots, applyOptimisticBusy(reconciled.bots, acceptedSends));
      const same = bots === reconciled.bots && acceptedSends === reconciled.acceptedSends;
      return holdStopping(same ? reconciled : { ...reconciled, acceptedSends, bots }, [action.bot]);
    }
    case "messageAdded": {
      const bot = state.bots.find((b) => b.threadId === action.threadId);
      if (!bot) {
        // room thread: plain linear append, no branching/mascot machinery
        const group = state.groups.find((g) => g.threadId === action.threadId);
        if (!group) return state;
        if (rowLinks(group.messages).ids.has(action.message.id)) return state;
        if (!group.hosted && action.message.parentId !== undefined && action.message.parentId !== group.messages.at(-1)?.id) return placedRoom(state, group, action.imported ? undefined : action.message.id, action.message);
        const messages = [...group.messages, action.message];
        handRowLinks(group.messages, messages, action.message);
        updateOpenRequests(group.messages, messages, action.message);
        return {
          ...state,
          groups: state.groups.map((g) => {
            if (g.id !== group.id) return g;
            const chat = { ...g, messages };
            return workerEvent(action.message) ? withWorkerProjection(chat) : chat;
          }),
        };
      }
      // A conflict can supply the linked answer before the stream supplies its parent.
      const { ids, parents } = rowLinks(bot.messages);
      const linkedChild = parents.has(action.message.id) ? bot.messages.findLast((row) => row.answersCard && row.parentId === action.message.id) : undefined;
      if (ids.has(action.message.id)) {
        const row = bot.messages.findLast((row) => row.id === action.message.id)!;
        if (action.keepLeaf || !(pendingAnswer in row)) return state;
        const { [pendingAnswer]: _pending, ...confirmed } = row;
        return updateBot(state, bot.id, (b) => patchMessage(b, confirmed));
      }
      const next = updateBot(action.workerPermissions ? rememberBranch(state, bot.id) : state, bot.id, (b) => {
        const message = action.keepLeaf && action.message.answersCard
          ? { ...action.message, [pendingAnswer]: true } : action.message;
        const appended = [...b.messages, message];
        const arrived = action.message.kind === "screen" ? keepNewestScreenFrames(appended) : appended;
        handRowLinks(b.messages, arrived, message);
        const messages = settledRows(arrived, b.activeLeafId, false, arrived === appended ? b.messages : undefined);
        const currentLeaf = b.activeLeafId ? b.messages.findLast((message) => message.id === b.activeLeafId) : undefined;
        const parentId = action.message.parentId ?? null;
        const currentLeafId = b.activeLeafId ?? null;
        const isLateArtifact = action.message.kind === "screen" && parentId !== currentLeafId;
        // Permissions come only with a version the PC selected: a new edit is followed even when its answer got here first.
        // Another PC's row can belong to a line that is not on screen; the server names the end that is.
        const keepCurrentLeaf = action.imported || ((action.keepLeaf || (linkedChild && !action.workerPermissions)) && (!parentId || parentId !== currentLeafId)) || Boolean(
          currentLeaf && (
            isLateArtifact ||
            (rowLinks(messages).parents.has(action.message.id) && messageIsAncestor(messages, currentLeaf.id, action.message.id)) ||
            (action.message.at < currentLeaf.at && parentId !== currentLeafId)
          ),
        );
        const chat = {
          ...b, messages,
          activeLeafId: keepCurrentLeaf ? b.activeLeafId
            : linkedChild ? followPendingAnswers(b.messages, linkedChild.id) : action.message.id,
          workerPermissions: keepCurrentLeaf ? b.workerPermissions : action.workerPermissions ?? b.workerPermissions,
          workerStatusLater: !keepCurrentLeaf && action.workerPermissions ? undefined : b.workerStatusLater,
        };
        const path = visibleCache.get(b.messages);
        // A missing parent arriving below its child can close a loop instead of extending the path.
        if (messages === appended && currentLeaf && parentId === currentLeafId && !parents.has(message.id) &&
          chat.activeLeafId === message.id && path?.leafId === parentId) {
          const visible = path.visible === b.messages ? messages : path.visible.concat(message);
          visibleCache.set(messages, { ...path, leafId: message.id, visible });
        }
        return !keepCurrentLeaf && workerEvent(action.message) ? withWorkerProjection(chat) : chat;
      });
      const motion =
        action.message.kind === "options"
          ? "thinking"
          : action.message.kind === "activity"
            ? action.message.tool?.ok === false
              ? "failure"
              : action.message.tool?.ok === true
                ? "success"
                : "working"
            : action.message.role === "bot" && action.message.kind === "text" && !isVoiceLine(action.message)
              ? "blink"
              : null;
      const animated = motion ? withMascotMotion(next, bot.id, motion) : next;
      return animated;
    }
    case "messagePatched": {
      const bot = state.bots.find((b) => b.threadId === action.threadId);
      if (!bot) {
        const group = state.groups.find((g) => g.threadId === action.threadId);
        if (!group) return state;
        const next = patchMessage({ ...group, messages: patchGroupMessage(group.messages, action.message.id, () => action.message) }, action.message);
        const held = { ...holdOlderPatch(state, group, action.message), groups: state.groups.map((g) => (g.id === group.id ? next : g)) };
        const row = group.messages.find((m) => m.id === action.message.id);
        return (row ? action.message.parentId === undefined || row.parentId === action.message.parentId : !action.moved) ? held : placedRoom(held, { ...next, moved: [...group.moved ?? [], ...(row ? [] : [action.message.id])] }, undefined, row && action.message);
      }
      const motion =
        action.message.kind === "activity"
          ? action.message.tool?.ok === false
            ? "failure"
            : action.message.tool?.ok === true
              ? "success"
              : "working"
          : null;
      const held = holdOlderPatch(state, bot, action.message);
      const next = motion ? withMascotMotion(held, bot.id, motion) : held;
      return updateBot(next, bot.id, (b) => {
        const placed = placedRow(b, action.message);
        const patched = patchMessage(b, placed);
        // a change that moves no row, as each piece of a reply, leaves every place as it is
        return placed === action.message ? patched : { ...patched, messages: settledRows(patched.messages, b.activeLeafId) };
      });
    }
    case "screenFrame":
      return {
        ...withMascotMotion(state, action.botId, "success"),
        provisioning: { ...state.provisioning, [action.botId]: false },
      };
    case "provisioning":
      return {
        ...(action.on ? withMascotMotion(state, action.botId, "launch") : state),
        provisioning: { ...state.provisioning, [action.botId]: action.on },
      };
    case "setModel":
      return updateBot(state, action.botId, (b) => ({ ...b, ...withModelPick(b, action.selection) }));
    case "notice":
      // a clear takes down only its own notice, never one that came after
      if (!action.clear) return { ...state, notice: action.notice };
      return state.notice === action.notice ? { ...state, notice: null } : state;
    case "connected":
      return state.connected === action.value ? state : { ...state, connected: action.value, hasConnected: state.hasConnected || action.value, signedOut: state.signedOut && !action.value };
    case "signedOut":
      return state.connected || state.signedOut ? state : { ...state, signedOut: true };
    case "error":
      return {
        ...(action.message && state.selectedId
          ? withMascotMotion(state, state.selectedId, "alert")
          : state),
        error: action.message,
        errorNonce: (state.errorNonce ?? 0) + 1,
        errorRaw: action.raw,
      };
    // Bot settings and app settings share the right slot.
    case "toggleSettings": {
      const open = action.open ?? !state.settingsOpen;
      return {
        ...state,
        settingsOpen: open,
        settingsMemoryTarget: open && action.memory ? { target: action.memory, nonce: (state.settingsMemoryNonce ?? 0) + 1 } : null,
        settingsMemoryNonce: (state.settingsMemoryNonce ?? 0) + (open && action.memory ? 1 : 0),
        settingsAvatarRequest: !open ? 0 : action.avatar ? (state.settingsAvatarRequest ?? 0) + 1 : 0,
        settingsKeepGoingRequest: !open ? 0 : action.keepGoing ? (state.settingsKeepGoingRequest ?? 0) + 1 : 0,
        inspectorOpen: open ? false : state.inspectorOpen,
        appSettingsOpen: open ? false : state.appSettingsOpen,
      };
    }
    case "togglePlugins":
      return { ...state, pluginsOpen: action.open ?? !state.pluginsOpen };
    case "focusMessage":
      return {
        ...state,
        focusMessage: {
          threadId: action.threadId,
          messageId: action.messageId,
          query: action.query,
          fromSearch: action.fromSearch,
          nonce: (state.focusMessage?.nonce ?? 0) + 1,
          consumed: false,
        },
      };
    case "focusMessageConsumed":
      return state.focusMessage?.nonce === action.nonce ? consumeFocus(state) : state;
    case "mascotMotionDone":
      return state.mascotMotion?.nonce === action.nonce ? { ...state, mascotMotion: null } : state;
    case "setWorkspaceOpen": {
      if (state.workspaceOpen === action.open) return state;
      return { ...state, workspaceOpen: action.open };
    }
    // the window just regained focus/visibility with an unread chat still
    // on screen - that is the user reading it, same as opening it fresh
    case "windowActivated": {
      if (!routineChatOnScreen(state)) return state;
      // Focus or a panel closing can put the current conversation back in view.
      const selectedUnread =
        state.bots.some((b) => b.id === state.selectedId && b.unread && (action.opened || !unreadByHand(b)) && !unseenWakeChat(state.routineRuns, b)) ||
        state.groups.some((g) => g.id === state.selectedId && g.unread);
      if (!selectedUnread) return state;
      return {
        ...state,
        bots: state.bots.map((b) => (b.id === state.selectedId && !unseenWakeChat(state.routineRuns, b) ? { ...b, unread: false } : b)),
        groups: state.groups.map((g) => (g.id === state.selectedId ? { ...g, unread: false } : g)),
      };
    }
    case "toggleInspector": {
      const open = action.open ?? !state.inspectorOpen;
      return {
        ...state,
        inspectorOpen: open,
        settingsOpen: open ? false : state.settingsOpen,
        appSettingsOpen: open ? false : state.appSettingsOpen,
      };
    }
    case "toggleAppSettings": {
      const open = action.open ?? !state.appSettingsOpen;
      return {
        ...state,
        ...appSettingsNavigation(state, action),
        appSettingsSkins: open && action.skins ? action.skins : null,
        appSettingsShortcut: open && action.shortcut ? action.shortcut : null,
        appSettingsStorage: open && Boolean(action.storage),
        settingsOpen: open ? false : state.settingsOpen,
        inspectorOpen: open ? false : state.inspectorOpen,
        pluginsOpen: open ? false : state.pluginsOpen,
      };
    }
    case "updateBot": {
      const mascotChanged =
        Object.prototype.hasOwnProperty.call(action.patch, "color") ||
        Object.prototype.hasOwnProperty.call(action.patch, "mascotExpression");
      const animated = mascotChanged
        ? withMascotMotion(state, action.botId, "customize")
        : state;
      const target = animated.bots.find((bot) => bot.id === action.botId);
      const chiefSection = (action.patch.section ?? target?.section)?.trim() || "";
      const next = action.patch.chiefOfStaff
        ? {
            ...animated,
            bots: animated.bots.map((b) =>
              b.id === action.botId || (b.section?.trim() || "") !== chiefSection
                ? b
                : { ...b, chiefOfStaff: false },
            ),
          }
        : animated;
      const { acknowledgeLocalAuto: _ack, ...botPatch } = action.patch;
      return updateBot(next, action.botId, (b) => ({ ...b, ...botPatch }));
    }
    // A branch that arrived since the list brought its own status, so only chats still waiting for theirs take it.
    case "workerStatus": {
      const apply = <T extends Bot | Group>(chat: T): T => {
        const late = chat.workerStatusLater ? action.threads[chat.threadId] : undefined;
        if (!late) return chat;
        const patches = state.olderPatches[chat.threadId];
        return withWorkerProjection({
          ...chat, workerStatusLater: undefined,
          workerPermissions: late.workerPermissions.map((row) => patches?.[row.id] ?? row),
          messages: chat.messages.map((row) => row.workerPermissionSettled && late.open.includes(row.id) ? { ...row, workerPermissionSettled: undefined } : row),
        });
      };
      const bots = heldRows(state.bots, state.bots.map(apply));
      const groups = heldRows(state.groups, state.groups.map(apply));
      return bots === state.bots && groups === state.groups ? state : { ...state, bots, groups };
    }
    case "threadActive": {
      const bot = state.bots.find((b) => b.threadId === action.threadId);
      if (!bot) return placedRoom(state, state.groups.find((g) => g.threadId === action.threadId && (state.olderPatches[g.threadId]?.[action.activeLeafId] || g.messages.some((m) => m.id === action.activeLeafId))), action.activeLeafId);
      return updateBot(rememberBranch(state, bot.id), bot.id, (b) => {
        const activeLeafId = followPendingAnswers(b.messages, action.activeLeafId);
        return { ...b, messages: settledRows(b.messages, activeLeafId, true), activeLeafId, earlierRequests: activeLeafId === b.activeLeafId ? b.earlierRequests : undefined, workerPermissions: action.workerPermissions, workerStatusLater: undefined };
      });
    }
    // optimistic leaf move; the server's thread frame confirms it later
    case "switchBranch": {
      const bot = state.bots.find((b) => b.id === action.botId);
      if (!bot) return state;
      let cur = action.messageId;
      const newest = new Map<string, Message>();
      for (const row of bot.messages) {
        const { parentId } = row;
        const other = parentId ? newest.get(parentId) : undefined;
        if (parentId && (!other || row.at >= other.at)) newest.set(parentId, row);
      }
      // rows that wait for their place can close a loop with the page just loaded
      for (const passed = new Set<string>(); !passed.has(cur) && newest.has(cur); ) {
        passed.add(cur);
        cur = newest.get(cur)!.id;
      }
      return updateBot(rememberBranch(state, action.botId), action.botId, (b) => ({
        ...b, activeLeafId: cur, earlierRequests: cur === b.activeLeafId ? b.earlierRequests : undefined, workerPermissions: cur === b.activeLeafId ? b.workerPermissions : undefined,
        workerStatusLater: cur === b.activeLeafId ? b.workerStatusLater : undefined,
      }));
    }
    // optimistic room edits; the server's group frame confirms them later
    case "patchGroup":
      return {
        ...state,
        groups: state.groups.map((g) => (g.id === action.groupId ? { ...g, ...action.patch } : g)),
      };
    case "toggleReaction": {
      const toggle = (m: Message): Message => {
        if (m.id !== action.messageId) return m;
        const reactions = m.reactions ?? [];
        const at = reactions.findIndex((r) => r.emoji === action.emoji && r.by === "user");
        if (action.on === (at >= 0)) return m;
        const next = at >= 0 ? reactions.filter((_, i) => i !== at) : [...reactions, { emoji: action.emoji, by: "user" }];
        return { ...m, reactions: next.length ? next : undefined };
      };
      const next = {
        ...state,
        bots: state.bots.map((b) =>
          b.threadId === action.threadId ? { ...b, messages: b.messages.map(toggle) } : b,
        ),
        groups: state.groups.map((g) =>
          g.threadId === action.threadId ? { ...g, messages: g.messages.map(toggle) } : g,
        ),
      };
      // a row on an older page shows through a jump window
      const conversation = state.bots.find((b) => b.threadId === action.threadId) ?? state.groups.find((g) => g.threadId === action.threadId);
      const older = state.olderPatches[action.threadId]?.[action.messageId] ?? action.message;
      return conversation && older ? holdOlderPatch(next, conversation, toggle(older)) : next;
    }
    // handled entirely by the async wrapper
    case "pendingQueued": {
      if (state.consumedQueueIds[action.queueId]) {
        const consumedQueueIds = { ...state.consumedQueueIds };
        delete consumedQueueIds[action.queueId];
        return { ...state, consumedQueueIds };
      }
      const prev = state.pendingQueued[action.threadId] ?? [];
      // A promotion can confirm a wait, but its late POST must never
      // recreate a bubble that the queue drain or Cancel already removed.
      if (action.promoted) {
        if (!action.waited || !prev.some(entry => entry.queueId === action.queueId && !entry.waited)) return state;
        const held = prev.map(entry => entry.queueId === action.queueId ? { ...entry, waited: true } : entry);
        return { ...state, pendingQueued: { ...state.pendingQueued, [action.threadId]: held } };
      }
      if (prev.some((entry) => entry.queueId === action.queueId)) return state;
      return {
        ...state,
        pendingQueued: {
          ...state.pendingQueued,
          [action.threadId]: [...prev, { queueId: action.queueId, text: action.text, pasted: action.pasted, turnModel: action.turnModel, at: action.at, sendId: action.sendId, replyToId: action.replyToId, reason: action.reason, waited: action.waited, sendSeq: action.sendSeq, sentAfterId: action.sentAfterId }]
            .sort((a, b) => a.sendSeq && b.sendSeq ? a.sendSeq - b.sendSeq : 0),
        },
      };
    }
    case "queueWaiting":
      return { ...state, pendingQueued: { ...state.pendingQueued, [action.threadId]: withWaiting(state, action.threadId, action.queued) } };
    case "consumePendingQueued": {
      const prev = state.pendingQueued[action.threadId] ?? [];
      const at = prev.findIndex((entry) => entry.queueId === action.queueId);
      if (at < 0) {
        return {
          ...state,
          consumedQueueIds: rememberConsumedQueueId(state.consumedQueueIds, action.queueId),
        };
      }
      const rest = prev.filter((_, i) => i !== at);
      const pendingQueued = { ...state.pendingQueued };
      if (rest.length) pendingQueued[action.threadId] = rest;
      else delete pendingQueued[action.threadId];
      return { ...state, pendingQueued };
    }
    case "cancelQueued": {
      const prev = state.pendingQueued[action.threadId] ?? [];
      const rest = prev.filter((entry) => entry.queueId !== action.queueId);
      if (rest.length === prev.length) return state;
      const pendingQueued = { ...state.pendingQueued };
      if (rest.length) pendingQueued[action.threadId] = rest;
      else delete pendingQueued[action.threadId];
      return { ...state, pendingQueued };
    }
    case "sendQueuedNow":
    case "cancelEdit":
    case "cancelWaiting":
    case "sendRoom":
      return state;
    case "send": {
      const dismissed = dismissOnboardingCard(state, action.botId);
      const bot = dismissed.bots.find((candidate) => candidate.id === action.botId);
      if (!bot) return withMascotMotion(dismissed, action.botId, "working");
      const sendId = action.sendId ?? crypto.randomUUID();
      const paint = acceptedSendPaint({ alreadyBusy: Boolean(bot.busy) });
      const threadId = action.threadId ?? bot.threadId;
      // a new send is a new turn: the last Stop's hold must not hide it
      const { [action.botId]: _superseded, ...stoppingBots } = dismissed.stoppingBots;
      let next: AppState = {
        ...dismissed,
        stoppingBots,
        acceptedSends: rememberAcceptedSend(dismissed.acceptedSends, threadId, {
          sendId,
          kind: paint.kind,
          text: action.text,
          at: action.actedAt ?? sendClock(bot.messages),
          sendSeq: action.sendSeq,
          sentAfterId: action.sentAfterId,
          after: action.after,
          replyToId: action.replyToId,
          answersCard: action.cardId,
          posting: action.posting,
        }),
      };
      if (paint.kind === "thinking") {
        next = updateBot(next, action.botId, (current) => ({
          ...current,
          busy: true,
          activity: "working",
        }));
      }
      return withMascotMotion(next, action.botId, "working");
    }
    case "sendGroup": {
      const group = state.groups.find((candidate) => candidate.id === action.groupId);
      if (!group) return state;
      const sendId = action.sendId ?? crypto.randomUUID();
      const paint = acceptedSendPaint({ alreadyBusy: Boolean(group.busyBotId) });
      const send: AcceptedSend = {
        sendId,
        kind: paint.kind,
        text: action.text,
        at: action.actedAt ?? sendClock(group.messages),
        sendSeq: action.sendSeq,
        sentAfterId: action.sentAfterId,
        waited: action.waited,
        replyToId: action.replyToId,
        answersCard: action.cardId ?? action.questionId ?? action.pickOf,
        mentionIds: action.mentionIds,
        mentionAt: action.mentionAt,
        posting: true,
      };
      if (!group.dm && send.kind === "thinking") {
        const members = group.memberIds.map((id) => state.bots.find((bot) => bot.id === id)).filter((bot): bot is Bot => Boolean(bot));
        send.waitForRoomSpeaker = groupPresencePrediction(send, group, members, state.groups).waitForRoomSpeaker === true;
      }
      return {
        ...state,
        acceptedSends: rememberAcceptedSend(state.acceptedSends, action.threadId ?? group.threadId, send),
      };
    }
    case "sendSettled": {
      const acceptedSends = settleAcceptedSend(state.acceptedSends, action.threadId, action.sendId, action.queued);
      const next = acceptedSends === state.acceptedSends ? state : { ...state, acceptedSends };
      return action.idleBot && !hasAcceptedThinking(acceptedSends[action.threadId]) ? updateBot(next, action.idleBot, (current) => ({ ...current, busy: false, activity: "idle" })) : next;
    }
    case "sendWaiting": {
      // the first try's Thinking ends: nothing runs until the line reaches the PC
      const next = reducer(state, { type: "sendRejected", threadId: action.threadId, botId: action.botId, sendId: action.send.sendId });
      return { ...next, acceptedSends: holdAcceptedSend(next.acceptedSends, action.threadId, action.send) };
    }
    case "sendRejected": {
      const rejected = (state.acceptedSends[action.threadId] ?? []).find(
        (entry) => entry.sendId === action.sendId,
      );
      const acceptedSends = forgetAcceptedSend(state.acceptedSends, action.threadId, action.sendId);
      let next: AppState = { ...state, acceptedSends };
      if (
        rejected?.kind === "thinking" &&
        action.botId &&
        !hasAcceptedThinking(acceptedSends[action.threadId])
      ) {
        const bot = next.bots.find((candidate) => candidate.id === action.botId);
        const last = bot?.messages.at(-1);
        if (!bot || last?.sendId !== action.sendId) {
          next = updateBot(next, action.botId, (current) => ({
            ...current,
            busy: false,
            activity: current.activity === "working" ? "idle" : current.activity,
          }));
        }
      }
      return next;
    }
    case "interrupt": {
      const bot = state.bots.find((candidate) => candidate.id === action.botId);
      if (!bot || state.stoppingBots[bot.id]) return state;
      // a send still "thinking" never reached the server, so it is not what failure restores
      const busy = Boolean(bot.busy) && !hasAcceptedThinking(state.acceptedSends[bot.threadId]);
      const hold: StopHold = { until: action.until ?? Date.now() + STOP_HOLD_MS, busy, activity: busy ? bot.activity : "idle" };
      return holdStopping(
        {
          ...state,
          acceptedSends: clearAcceptedThinking(state.acceptedSends, bot.threadId),
          stoppingBots: { ...state.stoppingBots, [bot.id]: hold },
        },
        [{ id: bot.id }],
      );
    }
    case "stopReleased": {
      const hold = state.stoppingBots[action.botId];
      if (hold?.until !== action.until) return state;
      const { [action.botId]: _released, ...stoppingBots } = state.stoppingBots;
      return updateBot({ ...state, stoppingBots }, action.botId, (current) => ({
        ...current,
        busy: hold.busy,
        activity: hold.activity,
      }));
    }
    case "interruptGroup": {
      const group = state.groups.find((candidate) => candidate.id === action.groupId);
      return group
        ? { ...state, acceptedSends: clearAcceptedThinking(state.acceptedSends, group.threadId) }
        : state;
    }
    case "editMessage":
      return withMascotMotion(state, action.botId, "working");
    case "dismissTaskRecovery":
      return {
        ...state,
        dismissedTaskRecovery: {
          ...state.dismissedTaskRecovery,
          [action.threadId]: { updatedAt: action.updatedAt, flushReason: action.flushReason },
        },
      };
    case "switchTask":
      return action.generation === undefined
        ? state
        : { ...state, taskSwitches: { ...state.taskSwitches, [action.botId]: { generation: action.generation, threadId: action.threadId } } };
    case "resumeTask":
    case "switchGroupTask":
      return state;
    case "taskPacket":
      return {
        ...state,
        bots: state.bots.map((bot) => ({
          ...bot,
          tasks: bot.tasks?.map((task) =>
            task.threadId === action.threadId ? { ...task, taskState: action.packet } : task,
          ),
        })),
        groups: state.groups.map((group) => ({
          ...group,
          taskState: group.threadId === action.threadId ? action.packet : group.taskState,
          tasks: group.tasks?.map((task) =>
            task.threadId === action.threadId ? { ...task, taskState: action.packet } : task,
          ),
        })),
      };
    case "taskSwitched": {
      if (action.generation !== undefined && state.taskSwitches[action.bot.id]?.generation !== action.generation) return state;
      const before = state.bots.find((bot) => bot.id === action.bot.id);
      if (before && before.threadId !== action.bot.threadId) state = leaveThread(state, before.threadId);
      const preSwitchIds = state.preSwitchMessageIds[action.bot.id];
      const choseBranchSince = action.generation !== undefined && state.branchChoices[action.bot.id] === action.generation;
      const tracked = before ? openedTaskPage(state, action.bot.id, before.threadId !== action.bot.threadId, true) : state;
      const switched = updateBot(tracked, action.bot.id, (bot) => {
        const snapshot = action.bot.messages ?? [];
        const page = bot.threadId === action.bot.threadId
          ? mergeTaskPage(state, bot, snapshot, action.bot, preSwitchIds, choseBranchSince)
          : freshMessagePage(snapshot, action.bot.hasMore);
        return withWorkerProjection({ ...bot, ...action.bot, earlierRequests: action.bot.earlierRequests, workerPermissions: action.bot.workerPermissions, workerStatusLater: undefined, ...page });
      });
      return reconcileSnapshotQueues(switched, [action.bot]);
    }
    case "newBot":
      return {
        ...state,
        createBotOpen: action.providerKind ?? true,
        settingsOpen: false,
        inspectorOpen: false,
        appSettingsOpen: false,
        pluginsOpen: false,
      };
    case "closeCreateBot":
      return { ...state, createBotOpen: false };
    case "duplicateBot":
    case "restoreBot":
    case "createGroup":
    case "removeGroupBot":
    case "deleteGroup":
    case "markRoutineRunSeen":
    case "holdError":
    // the dispatch wrapper holds the target in a ref until hydrate
    case "notificationSwitchPending":
      return state;
  }
}

function snapshotToCache(state: AppState, stream: TurnStreamState, items: Map<string, string>): CachedSnapshot {
  const live = Object.fromEntries(state.bots.flatMap((b) => {
    const text = liveReply(stream, b.threadId, visibleMessages(b).at(-1)?.id)?.text;
    return text ? [[b.threadId, text]] : [];
  }));
  return {
    live,
    liveItems: items.size ? Object.fromEntries([...items].filter(([threadId]) => live[threadId])) : undefined,
    bots: state.bots.map((b) => ({ ...b, messages: cachedTail(storedPath(b).length ? storedPath(b) : previewMessages(b)) })),
    groups: state.groups.map((g) => ({ ...g, messages: cachedTail(g.messages) })),
    selectedId: state.selectedId,
    // preserveRateLimits would keep a stale usage window past the live fetch.
    instances: state.instances.map(({ rateLimits: _rateLimits, ...instance }) => instance),
    profile: state.config ? state.config.profile : state.cachedProfile,
    joinedRoom: joinedRoomToKeep(CACHED_TAIL_MESSAGES),
  };
}

const OPEN_CHAT = "omb-window-chat";

function withCachedSnapshot(state: AppState): { state: AppState; stream: TurnStreamState; items?: Map<string, string> } {
  const cached = readSnapshotCache();
  noteCacheLoaded(cached !== null);
  let selectedId = cached?.selectedId ?? "";
  try {
    selectedId = sessionStorage.getItem(OPEN_CHAT) ?? selectedId;
  } catch { /* storage blocked */ }
  // A different window can save the shared snapshot without this chat.
  if (!cached || (selectedId && !hasChat(cached, selectedId))) return { state: { ...state, selectedId }, stream: EMPTY_STREAM };
  const { profile, joinedRoom, live = {}, liveItems = {}, ...snapshot } = cached;
  restoreJoinedRoom(joinedRoom);
  // only the server knows who is at work
  const bots = snapshot.bots.map((bot) => bot.busy ? { ...bot, busy: false, activity: bot.activity === "waiting-on-you" ? bot.activity : "idle" as const } : bot);
  const turn = Object.fromEntries(bots.filter((bot) => live[bot.threadId]).map((bot) => [bot.threadId, currentTurnId(EMPTY_STREAM, bot.threadId, visibleMessages(bot).at(-1)?.id)]));
  const reveal = Object.fromEntries(Object.entries(live).map(([threadId, text]) => [threadId, { whole: text.length, ended: true, cached: true }]));
  return { state: { ...state, ...snapshot, bots, selectedId, cachedProfile: profile }, stream: { ...EMPTY_STREAM, streaming: live, turn, reveal }, items: new Map(Object.entries(liveItems)) };
}

export const initialState: AppState = {
  bots: [],
  groups: [],
  instances: [],
  config: null,
  selectedId: "",
  workspaceOpen: false,
  routines: [],
  routineRuns: [],
  createBotOpen: false,
  composerFocusBotId: null,
  settingsOpen: false,
  settingsAvatarRequest: 0,
  settingsKeepGoingRequest: 0,
  settingsMemoryTarget: null,
  settingsMemoryNonce: 0,
  revealed: 0,
  pluginsOpen: false,
  inspectorOpen: false,
  appSettingsOpen: false,
  appSettingsSection: "general",
  appSettingsPage: false,
  appSettingsSkins: null,
  appSettingsShortcut: null,
  appSettingsStorage: false,
  provisioning: {},
  focusMessage: null,
  connected: false,
  hasConnected: false,
  signedOut: false,
  hydrated: false,
  botsUnreadable: false,
  createdSections: [],
  error: null,
  mascotMotion: null,
  pendingQueued: {},
  consumedQueueIds: {},
  olderPatches: {},
  snapshots: 0,
  pagesAhead: 0,
  dismissedTaskRecovery: {},
  acceptedSends: {},
  stoppingBots: {},
  terminalAttention: {},
  terminalPanes: {},
  preSwitchMessageIds: {},
  taskSwitches: {},
  branchChoices: {},
};

// ── API client ─────────────────────────────────────────────────────────
/** Messages per conversation a hydrate or scrollback request asks for - the
 * server's page cap. Tool-heavy threads hide ~9 of every 10 rows, so a
 * smaller page can leave a first screen with only a handful of bubbles. */
export const MESSAGE_PAGE = 200;

export function api(...args: Parameters<typeof request>): Promise<any> {
  const call = request(...args);
  const method = args[1]?.method?.toUpperCase() ?? "GET";
  return method === "GET" || method === "HEAD" ? call : holdReload(call);
}

type KeptAction = Extract<Action, { type: "send" | "sendGroup" | "sendRoom" }> & { sendId: string; threadId: string; keep: NonNullable<Extract<Action, { type: "send" }>["keep"]> };
/** A line of this window on its way to the PC until the PC answers. Storage has a copy, for when this window is gone.
 * `posted`: a request for it was started, so the PC may have it. */
type WaitingSend = { action: KeptAction; posted: boolean; preview?: boolean };
type PostingSend = { cut: AbortController; point?: true; action?: KeptAction; posted?: true; takenBack?: true; stop?: Promise<{ removed: boolean; returned: boolean }> };
type Decision = { click: Extract<Action, { type: "decideRequest" }>; deny?: () => void };
/** A click on Resume until it ends. `waits`: the server took it and ends it with an event. `cut`: its live stream lost events, maybe that one. */
type ResumeClick = { packet: TaskResumePacket; settle: (error: string | null, waits?: boolean) => void; waits?: boolean; cut?: true };
/** A line taken back that the PC may have. `asked`: the live link on which the PC was told. `saved`: storage knows it was taken back. */
type Withdrawal = { draftId: string; threadId: string; sendId: string; botId: string; asked?: number; saved: boolean };

type ChangeAction = Extract<Action, { type: "updateBot" | "patchGroup" | "setModel" }>;
/** Earlier work for this bot or group, across chats. Older pages read the later lines from `lines`. */
type WaitingChange = { action: ChangeAction; was: Record<string, unknown>; prior?: Record<string, unknown[]>; threadId: string; behind: string[]; lines?: string[] };
const changedFields = (action: ChangeAction): Record<string, unknown> => (action.type === "setModel" ? { modelSelection: action.selection } : action.patch);
const changedRow = (action: ChangeAction): string => (action.type === "patchGroup" ? action.groupId : action.botId);
/** The PC may write the parts of a value in another order. */
const inOrder = (value: unknown) => JSON.stringify(value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value).sort() : value);

const keepWithdrawal = ({ draftId, threadId, sendId, botId }: Omit<Withdrawal, "saved">): boolean =>
  keepUnconfirmedSend(draftId, { sendId, threadId, text: "", requestText: "", sending: { botId, withdrawn: true } });

/** A different tab can take a line back even while this one holds its lock. */
const endedElsewhere = (sendId: string): boolean => {
  // Clearing the store on sign-out is not a Cancel. Taking the last line back leaves an empty list.
  const stored = unconfirmedSend(sendId, true);
  return stored === null || Boolean(stored?.sending.withdrawn);
};

const keepSend = ({ keep, ...action }: KeptAction, waiting?: { posted: boolean }, joined?: true): boolean => {
  // asked for first, so no other window can find the line without its owner
  void claimLine(action.sendId);
  return keepUnconfirmedSend(keep.draftId, {
    sendId: action.sendId, text: keep.text, requestText: action.text, pasted: keep.pasted, attached: keep.attached, replyToId: action.replyToId, threadId: action.threadId,
    mentionIds: action.mentionIds,
    mentionAt: action.mentionAt,
    picks: keep.picks,
    shownQuestion: keep.shownQuestion,
    ...(action.type === "send" ? { after: action.after, questionId: action.cardId } : { questionId: action.questionId }),
    sending: {
      ...(action.type === "send" ? { botId: action.botId } : action.type === "sendRoom" ? { room: { chipIds: [], fileIds: action.fileIds } } : { groupId: action.groupId, responder: action.responder, joiningBotId: action.joiningBotId, waited: action.waited, pickOf: action.pickOf }),
      actedAt: action.actedAt, sendSeq: action.sendSeq, sentAfterId: action.sentAfterId, behind: keep.behind ?? [], joined,
      waiting: waiting && true, unsent: waiting?.posted === false || undefined,
      attachments: waiting && (keep.attachments ?? (waiting.posted ? undefined : keep.finished)),
    },
  });
};

/** A line from storage: the last page left it, or a window that has closed. */
function storedLine(draftId: string, send: UnconfirmedRecord): WaitingSend {
  const { sending, sendId, text, requestText, replyToId, threadId, after, mentionIds, mentionAt, questionId, pasted, attached } = send;
  const failed = { sendId, text, requestText, replyToId, threadId, after, mentionIds, mentionAt, picks: send.picks, questionId, shownQuestion: send.shownQuestion, pasted, ...unsentChips(sending.attachments), attached };
  const action = {
    ...(sending.room ? { type: "sendRoom" as const, mentionIds, mentionAt, questionId, fileIds: sending.room.fileIds, posted: !sending.unsent, reached: true } : sending.groupId ? { type: "sendGroup" as const, groupId: sending.groupId, responder: sending.responder, joiningBotId: sending.joiningBotId, mentionIds, mentionAt, questionId, waited: sending.waited, pickOf: sending.pickOf } : { type: "send" as const, botId: sending.botId!, after, cardId: questionId, mentionIds, mentionAt }),
    text: requestText, sendId, replyToId, threadId, actedAt: sending.actedAt, sendSeq: sending.sendSeq, sentAfterId: sending.sentAfterId,
    keep: { draftId, text, pasted, attached, picks: send.picks, shownQuestion: send.shownQuestion, behind: sending.behind, attachments: sending.attachments, onUploaded: (sent: string, chips: Attachment[]) => void Object.assign(failed, { requestText: sent, ...unsentChips(chips) }) },
    onError: () => void rememberFailedComposerSend(draftId, failed),
  };
  return { action, posted: !sending.unsent };
}

/** Phone browsers fail in-flight fetches when the tab backgrounds, even ones the server already accepted.
 * Without `text` the sendId alone counts: without locks two windows may each have uploaded the line's file. */
async function recoverSend(state: AppState, threadId: string, sendId: string, text?: string) {
  const isSend = (message: Message) =>
    message.role === "user" && message.sendId === sendId && (text === undefined || message.text === text.trim());
  const held = (
    state.bots.find((bot) => bot.threadId === threadId)?.messages ??
    state.groups.find((group) => group.threadId === threadId)?.messages
  )?.find(isSend);
  if (held) return { accepted: held, rows: [], reached: true };
  let reached = true;
  const page = await api(`/api/threads/${threadId}/messages?limit=200`, { signal: AbortSignal.timeout(5_000) }).catch((error) => {
    reached = !noAnswer(error);
    return null;
  });
  const rows: Message[] = Array.isArray(page?.messages) ? page.messages : [];
  return { accepted: rows.find(isSend), rows, reached };
}

function normalizeSnapshotFailure(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

/** Only the chat snapshot gates the live cursor after a refused resume. */
export async function loadSnapshotBoundary<Key extends string>(
  loadChat: () => Promise<void>,
  peripherals: readonly PeripheralSnapshotLoad<Key>[],
  onPeripheralFailure: (part: PeripheralSnapshotLoad<Key>, error: Error) => void,
): Promise<boolean> {
  const chat = loadChat();
  for (const part of peripherals) {
    void part.load().catch((error) => onPeripheralFailure(part, normalizeSnapshotFailure(error)));
  }
  return chat.then(() => true, () => false);
}

/** Per-frame stream state lives in its OWN context: token frames update only
 * the components that read this hook (the chat's streaming tail), while every
 * useStore consumer — sidebar, mascots, pickers, the settled transcript —
 * keeps its render tree untouched during a stream. */
const EMPTY_STREAM: TurnStreamState = { streaming: {}, reasoning: {}, signal: {}, gen: {}, turn: {} };
const StreamContext = createContext<TurnStreamState>(EMPTY_STREAM);

export function useStreaming() {
  return useContext(StreamContext);
}

type StreamSource = { get: () => TurnStreamState; subscribe: (listener: () => void) => () => void };
const StreamSourceContext = createContext<StreamSource>({ get: () => EMPTY_STREAM, subscribe: () => () => {} });

/** Re-renders only when `select` gives a new value by `equal`, so a chat skips frames of other threads and of its own typed text. */
export function useStreamSelect<T>(select: (stream: TurnStreamState) => T, equal: (a: T, b: T) => boolean = Object.is): T {
  const source = useContext(StreamSourceContext);
  const last = useRef<{ value: T } | null>(null);
  return useSyncExternalStore(source.subscribe, () => {
    const value = select(source.get());
    if (last.current && equal(last.current.value, value)) return last.current.value;
    last.current = { value };
    return value;
  });
}

type StateListener = (state: AppState, action?: Action, before?: AppState) => void;
type StateSource = { uncoveredThread: { current?: string }; get: () => AppState; turnOrigin: Store["turnOrigin"]; subscribe: (listener: StateListener) => () => void };
const StateSourceContext = createContext<StateSource | null>(null);

/** Re-renders only when `select` gives a new value by `equal`; useStore re-renders on every state change. */
export function useStoreSelect<T>(select: (state: AppState) => T, equal: (a: T, b: T) => boolean = Object.is): T {
  const source = useContext(StateSourceContext);
  if (!source) throw new Error("useStoreSelect outside provider");
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const drawn = useRef<{ value: T; select: typeof select; equal: typeof equal } | null>(null);
  const picked = select(source.get());
  const value = drawn.current && equal(drawn.current.value, picked) ? drawn.current.value : picked;
  useLayoutEffect(() => {
    drawn.current = { value, select, equal };
  });
  // Not useSyncExternalStore: it would draw this apart from the caller's own setState, and a swiped page would be built twice.
  useLayoutEffect(() => source.subscribe((state) => {
    const now = drawn.current;
    if (now && !now.equal(now.value, now.select(state))) redraw();
  }), [source]);
  return value;
}

/** `equal` for a selector that picks several values into one flat object. */
export function sameFields<T extends object>(a: T, b: T) {
  return (Object.keys(a) as (keyof T)[]).every((key) => Object.is(a[key], b[key]));
}

/** `equal` for a list: the same rows in the same order, judged by `fields` alone. */
export function sameRows<K extends PropertyKey>(fields: readonly K[]) {
  return <T extends Partial<Record<K, unknown>>>(a: readonly T[], b: readonly T[]) =>
    a === b || (a.length === b.length && a.every((row, i) => row === b[i] || fields.every((key) => Object.is(row[key], b[i][key]))));
}

/** A bot list judged by how each bot looks and is named, for a reader that shows faces. */
export const sameFaces = sameRows(["id", "name", "hidden", "color", "mascotStyle", "mascotExpression", "avatarUrl", "avatarCrop"]);

export function useStoreSource() {
  const source = useContext(StateSourceContext);
  if (!source) throw new Error("useStoreSource outside provider");
  return source;
}

/** The state at the moment of a click, for a handler whose component must not re-render with the store. */
export const useStoreRead = () => useStoreSource().get;

export function useUncoveredThread() {
  const source = useContext(StateSourceContext);
  if (!source) throw new Error("useUncoveredThread outside provider");
  return source.uncoveredThread;
}

const DispatchContext = createContext<React.Dispatch<Action> | null>(null);

/** What an engine check came back with: the current rows, or why there are none. */
export type EngineCheck = InstanceInfo[] | "signedOut" | "failed";

/** The server's last engine check, for code outside React. Screens use refreshInstances() and state.instances. */
export const lastEngineCheck = async (): Promise<InstanceInfo[]> => (await api("/api/instances")).instances;

interface Store {
  state: AppState;
  dispatch: React.Dispatch<Action>;
  reconnectLive: () => void;
  /** Commit any debounced profile edits before an operation reads the bot. */
  flushBotPatches: (botId: string) => Promise<void>;
  /** `passive` re-probes without starting WSL; true allows WSL; default reads the last check. */
  refreshInstances: (mode?: boolean | "passive" | "failed") => Promise<EngineCheck>;
  /** Raise it when newer rows land another way: a check already out can no longer replace them. */
  instancesVersion: { current: number };
  chatChoice: { readonly current: number };
  turnOrigin: (threadId: string) => WorkStart | undefined;
}

const StoreContext = createContext<Store | null>(null);
type StoreActions = Omit<Store, "state" | "turnOrigin">;
const StoreActionsContext = createContext<StoreActions | null>(null);
const ConnectedContext = createContext(true);
export const CatchingUpContext = createContext(false);

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

// Every path that moves the open chat goes through here (CHAT-JUMP diag).
function tracedReducer(state: AppState, action: Action): AppState {
  const next = reducer(state, action);
  if (state.selectedId && next.selectedId !== state.selectedId) reportChatSwitch(action, state.selectedId, next.selectedId);
  return next;
}

// Other chats come back as a short tail; ChatView pages the rest in when one opens.
const chatList = async ({ selectedId, bots, groups }: AppState, signal?: AbortSignal) => {
  const idsAtAsk = new Set([...bots, ...groups].map((chat) => chat.id));
  const snapshot = await api(`/api/bots?messages=${MESSAGE_PAGE}`, { signal, headers: { "x-open-chat": selectedId, "x-worker-status": "later", ...firstBotsHeader() } });
  return { ...snapshot, idsAtAsk };
};

export function StoreProvider({ children }: { children: ReactNode }) {
  useLayoutEffect(watchChatInput, []);
  useLayoutEffect(watchListPress, []);
  useLayoutEffect(watchOnePress, []);
  const [cached] = useState(() => withCachedSnapshot(initialState));
  const [confirmed, setConfirmed] = useState(cached.state);
  const latest = useRef(confirmed);
  const stateListeners = useRef(new Set<StateListener>());
  // Asked before the first drawing, which takes longer than the ask on a cold start.
  const [firstList] = useState(() => canPrefetchChat(window.location) ? firstListAsked(chatList(confirmed).catch(() => null)) : undefined);
  // Keep receiving changes behind a pending deletion. A refusal reveals the latest
  // row in its own place, unless another window already deleted it.
  const [deleting, setDeleting] = useState<Extract<Action, { type: "deleteBot" | "groupDeleted" }>[]>([]);
  // Show changes another window is saving without changing the row a refusal will reveal.
  const [peerChanges, setPeerChanges] = useState<ChangeAction[]>([]);
  const state = useMemo(() => peerChanges.reduce(reducer, deleting.reduce(reducer, confirmed)), [confirmed, deleting, peerChanges]);
  useLayoutEffect(() => {
    if (state.botsUnreadable || (!state.hydrated && !state.selectedId)) return;
    try {
      if (state.selectedId) sessionStorage.setItem(OPEN_CHAT, state.selectedId);
      else sessionStorage.removeItem(OPEN_CHAT);
    } catch { /* storage blocked */ }
  }, [state.hydrated, state.botsUnreadable, state.selectedId]);
  const searchLanding = useRef<{ id: string; threadId: string; request: AbortController } | null>(null);
  const openingGroup = useRef<{ id: string; threadId: string } | null>(null);
  const selection = useRef(0);
  const chatChoice = useRef(0);
  const deletedOpen = useRef<{ id: string; at: number } | null>(null);
  const rawDispatch = useCallback((action: Action) => {
    noteDispatch(action);
    const before = latest.current;
    const next = tracedReducer(before, action);
    if (action.type === "select" || next.selectedId !== before.selectedId) selection.current++;
    if (action.type === "select" || (action.type === "botAdded" && action.activate !== false)) chatChoice.current++;
    const landing = searchLanding.current;
    if (landing && leftTask(before, next, landing.id, landing.threadId)) {
      landing.request.abort();
      searchLanding.current = null;
    }
    const group = openingGroup.current;
    if (group && leftTask(before, next, group.id, group.threadId)) openingGroup.current = null;
    latest.current = next;
    // React may replay this on another state when a paused draw comes back.
    setConfirmed((state) => state === before ? next : reducer(state, action));
    for (const listener of stateListeners.current) listener(next, action, before);
  }, []);
  useLayoutEffect(() => {
    if (deleting.length && state.selectedId && state.selectedId !== confirmed.selectedId) {
      rawDispatch({ type: "select", id: state.selectedId });
      deletedOpen.current = { id: confirmed.selectedId, at: selection.current };
    }
  }, [deleting, state.selectedId, confirmed.selectedId, rawDispatch]);
  const stateRef = useRef(state);
  const queueAlert = usePendingAlerts();
  const reconnectLiveRef = useRef<(() => void) | null>(null);
  const reconnectLive = useCallback(() => {
    trackStream(false);
    rawDispatch({ type: "connected", value: false });
    reconnectLiveRef.current?.();
  }, []);
  const sendStamps = useRef<SendStamps>({ sequences: new Map(), times: new Map() });
  if (stateRef.current !== state) sendStamps.current.times.clear();
  const viewedReplies = useRef(createViewedReplies());
  stateRef.current = state;
  const turnOriginRef = useRef<Store["turnOrigin"]>(null);
  const stateSource = useMemo<StateSource>(() => ({
    uncoveredThread: {},
    get: () => stateRef.current,
    turnOrigin: (threadId) => turnOriginRef.current?.(threadId),
    subscribe: (listener) => {
      stateListeners.current.add(listener);
      return () => stateListeners.current.delete(listener);
    },
  }), []);
  useMascotMotionExpiry(state.mascotMotion?.nonce, rawDispatch);
  const cancelledSendsRef = useRef(new Set<string>());
  const cardAnswerGate = useRef(createCardAnswerGate());
  const reconcileTaskCards = useRef<((bot: BotAnnouncement) => void) | undefined>(undefined);
  const seenPostsRef = useRef(new Set<string>());
  const [abandonedSends] = useState(unconfirmedSends);
  const [abandonedChanges] = useState(() => new Set(Object.keys(waitingChanges())));
  const liveChange = (id: string) => hasLineLocks && !abandonedChanges.has(id);
  // Every kept send of this window that has not reached the PC, by sendId. One goes out at a time per chat, oldest first.
  const waitingSends = useRef(new Map<string, WaitingSend>());
  /** Lines taken back that the PC still has to hear about, before any later line of their chat. */
  const withdrawals = useRef(new Map<string, Withdrawal>());
  /** First tries without an answer yet: a waiting line never passes an earlier one. */
  const unanswered = useRef(new Map<string, { threadId: string; sendSeq?: number; draftId: string }>());
  const joined = useRef(new Set<string>());
  /** The line each chat is sending right now. */
  const goingOut = useRef(new Map<string, string>());
  const keptPosts = useRef(new Set<AbortController>());
  /** Counts the times the link was really lost. */
  const liveLinks = useRef(0);
  const [opened, setOpened] = useState(0);
  const loseLiveRef = useRef<(() => void) | null>(null);
  const paintWaiting = useCallback(({ action }: WaitingSend) => rawDispatch({
    type: "sendWaiting",
    threadId: action.threadId,
    botId: action.type === "send" ? action.botId : undefined,
    send: {
      sendId: action.sendId, kind: "sends-next", waiting: true, at: action.actedAt, sendSeq: action.sendSeq, sentAfterId: action.sentAfterId, replyToId: action.replyToId,
      text: needsUpload(action.keep.attachments) ? waitingText(action.keep.text, action.keep.attachments!) : action.text,
      ...(action.type === "send" ? { after: action.after, answersCard: action.cardId } : { answersCard: action.type === "sendGroup" ? action.cardId ?? action.questionId : undefined, mentionIds: action.mentionIds, mentionAt: action.mentionAt }),
    },
  }), [rawDispatch]);
  const sendWaitingRef = useRef<() => void>(() => {});
  // a request from before the cut may never answer; its line goes again with the same sendId
  const cutKeptPosts = () => {
    for (const post of keptPosts.current) post.abort();
    cutRoomSends();
  };
  /** The kept changes that are this window's, by id. False: a closed window left it, and it is not in the lane here yet. */
  const ownChanges = useRef(new Map<string, boolean>());
  /** The newest edit of a bot as it is kept, for those that leave with it. */
  const newestEdit = useRef<{ name: string; place: LanePlace } | null>(null);
  // SAFETY: only this file writes them
  const changesKept = () => waitingChanges() as Record<string, WaitingChange>;
  const keptChanges = () => Object.entries(changesKept());
  const leftChanges = () => keptChanges().filter(([id]) => ownChanges.current.get(id) === false);
  const isMine = (sendId: string) => waitingSends.current.has(sendId) || withdrawals.current.has(sendId) || unanswered.current.has(sendId);
  // A new save can start on wake before the stream hands back the chat lines.
  const linkReady = (kind: "line" | "change" = "line") =>
    latest.current.connected && (!linesPaused() || (kind === "change" && navigator.onLine));
  const linkDown = (kind?: "line" | "change") => latest.current.hasConnected && !linkReady(kind);
  /** Takes over every stored line and change whose window is gone, all of them before the first goes out. */
  const takeOver = async (): Promise<void> => {
    // A cached chat can show waiting lines before its first connection. It cannot reserve them yet.
    const offline = hasLineLocks && !linkReady();
    if (!offline) for (const [sendId, held] of waitingSends.current) {
      if (!held.preview) continue;
      waitingSends.current.delete(sendId);
      rawDispatch({ type: "sendRejected", threadId: held.action.threadId, sendId });
    }
    const left = unconfirmedSends().filter(({ send }) => (!send.sending.room || send.sending.waiting) && (!isMine(send.sendId) || needsClaim(send.sendId)));
    const changes = offline ? [] : Object.keys(waitingChanges()).filter((id) => !ownChanges.current.has(id) || needsClaim(id));
    const claim = (ids: string[]) => Promise.all(ids.map((id) => offline || claimLine(id, () => void takeOver())));
    const [free, freeChanges] = await Promise.all([claim(left.map(({ send }) => send.sendId)), claim(changes)]);
    if (offline && linkReady()) return;
    const stillHere = changesKept();
    for (const id of changes.filter((id, at) => freeChanges[at] && stillHere[id] && !ownChanges.current.has(id))) ownChanges.current.set(id, false);
    if (hasLineLocks) {
      const peers = new Map<string, ChangeAction>();
      for (const [id, { action }] of Object.entries(stillHere)) {
        for (const [field, value] of Object.entries(changedFields(action))) {
          if (!["name", "description", "bulletin", "defaultResponder", "modelSelection"].includes(field)) continue;
          const key = changedRow(action) + " " + field;
          if (ownChanges.current.has(id)) peers.delete(key);
          else if (canFollowLine(id)) peers.set(key, action.type === "setModel" ? action : { ...action, patch: { [field]: value } });
        }
      }
      const next = [...peers.values()];
      setPeerChanges((old) => JSON.stringify(old) === JSON.stringify(next) ? old : next);
    }
    // read once more: gone means the line's window finished it
    const records = unconfirmedSends();
    for (const { send: { sendId } } of left.filter((_, at) => free[at])) {
      const record = records.find(({ send }) => send.sendId === sendId);
      if (!record || isMine(sendId)) continue;
      const { draftId, send: { threadId, sending } } = record;
      if (offline && sending.withdrawn) continue;
      reserveSend(sendStamps.current, threadId, 0, 0, sending.sendSeq ?? 0, true);
      if (sending.withdrawn) withdrawals.current.set(sendId, { draftId, threadId, sendId, botId: sending.botId!, saved: true });
      else {
        const held = storedLine(draftId, record.send);
        held.preview = offline;
        // Only old lines need the page's sequence to find what came before them.
        held.action.keep.behind ??= records.flatMap(({ send }) => send.threadId === threadId && (send.sending.sendSeq ?? 0) < (sending.sendSeq ?? 0) ? [send.sendId] : []);
        waitingSends.current.set(sendId, held);
        if (sending.waiting || held.action.keep.behind.length || linkDown()) paintWaiting(held);
        // its files take a moment to read back, so it draws again with them
        if (needsUpload(sending.attachments)) void loadWaitingFiles(sending.attachments!).then(() => waitingSends.current.has(sendId) && paintWaiting(held));
      }
    }
    sendWaitingRef.current();
  };
  useLayoutEffect(() => void takeOver(), []);
  /** Storage may work again: a line that has ended is ended there too. */
  const saveEnds = () => {
    saveLate();
    for (const back of withdrawals.current.values()) back.saved ||= keepWithdrawal(back);
  };
  useEffect(() => {
    const onStorage = ({ key, oldValue, newValue }: StorageEvent) => {
      draftChangedElsewhere(key, oldValue, newValue);
      if (key !== FAILED_SENDS_KEY && key !== CHANGES_KEY) return;
      if (hasLineLocks) void takeOver();
      else sendWaitingRef.current();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  const postingBotSends = useRef(new Map<string, PostingSend>());
  const decisions = useRef(new Map<string, Decision>());
  const reorderGeneration = useRef(0);
  const groupReorderGeneration = useRef(0);
  const modelPicks = useRef(new Map<string, { saving?: Promise<void>; taken?: ModelSelection; waits?: { selection: ModelSelection; place?: LanePlace } }>());
  const instanceReads = useRef({ asked: 0, landed: 0 });
  const instancesVersion = useRef(0);
  const taskSwitchGeneration = useRef(0);
  const [chatToSync, syncChat] = useState<{ threadId: string }>();
  useLayoutEffect(() => {
    if (chatToSync) void api(`/api/threads/${chatToSync.threadId}/messages?limit=0`).catch(() => {});
  }, [chatToSync]);
  const pendingNotificationSwitch = useRef<Extract<Action, { type: "notificationSwitchPending" }> | null>(null);
  const streamCurrent = useRef(false);
  const [catchingUp, setCatchingUp] = useState(() => Boolean(confirmed.bots.length || confirmed.groups.length));
  const [pagesIn, setPagesIn] = useState(0);
  // after the commit that draws the page, so what is asked again starts from its rows
  useEffect(() => { if (pagesIn) notePageIn(true); }, [pagesIn]);
  const pendingTaskResumes = useRef(new Map<string, ResumeClick>());
  const listCurrent = useRef(false);
  const awaitingEcho = useRef(new Map<string, Message>());
  const askOpenChatRef = useRef<(() => void) | null>(null);
  // per-frame stream-delta batching (see the "runtime" SSE case); stream
  // state is intentionally OUTSIDE the reducer so token frames re-render
  // only StreamContext consumers
  const [stream, setStream] = useState<TurnStreamState>(cached.stream);
  const streamRef = useRef(stream);
  streamRef.current = stream;
  // What the chats read: this PC's stream plus other PCs' previews.
  const shownRef = useRef(stream);
  const streamListeners = useRef(new Set<() => void>());
  const streamSource = useMemo<StreamSource>(() => ({
    get: () => shownRef.current,
    subscribe: (listener) => {
      streamListeners.current.add(listener);
      return () => streamListeners.current.delete(listener);
    },
  }), []);
  // Set below once the tail lookup exists; it reads refs only, so an older copy answers the same.
  const peerTail = useRef<(threadId: string) => string | undefined>(() => undefined);
  const peerPreviews = usePeerPreviews(stream, (threadId) => peerTail.current(threadId));
  shownRef.current = peerPreviews.shown;
  useLayoutEffect(() => {
    for (const listener of streamListeners.current) listener();
  }, [peerPreviews.shown]);
  const deltaBuffer = useRef(new Map<string, PendingDeltas>());
  const replyItems = useRef(cached.items ?? new Map<string, string>());
  const deltaFlush = useRef<number | null>(null);
  // A settled reply waits for its live text to finish typing; the thread's
  // later frames queue behind it so nothing lands out of order.
  const settling = useRef(new Map<string, (() => void)[]>());
  const releaseSettled = () => {
    for (const [threadId, held] of settling.current) {
      if (deltaBuffer.current.has(threadId)) continue;
      settling.current.delete(threadId);
      for (const replay of held) runOrReport(replay);
    }
  };
  // `reason` is what ended the stream, not just that it ended: only a turn
  // boundary or a rewind may also drop the thread's staging signal.
  const clearStream = (threadId: string, reason: TurnEvent = "settled-message", keepReply = false) => {
    // Drop the thread's un-flushed deltas too: the settled message that
    // triggered this clear already contains them. Without this, the pending
    // rAF re-creates a "ghost" stream bubble holding the tail fragment —
    // it renders below any card/chip that settled next (so a permission
    // card looks glued to the top), keeps the caret blinking while the bot
    // is actually waiting, and the next block's deltas append onto the
    // duplicated tail instead of starting a fresh bubble.
    deltaBuffer.current.delete(threadId);
    replyItems.current.delete(threadId);
    setStream((prev) => {
      const next = nextStreamState(prev, threadId, reason);
      if (keepReply && prev.streaming[threadId]) {
        return {
          ...next,
          streaming: { ...next.streaming, [threadId]: prev.streaming[threadId] },
          replyTurnId: prev.replyTurnId,
          turn: { ...next.turn, [threadId]: prev.turn?.[threadId] ?? "" },
          reveal: { ...next.reveal, [threadId]: { whole: prev.streaming[threadId].length, ended: true, cached: prev.reveal?.[threadId]?.cached } },
        };
      }
      return next;
    });
    releaseSettled();
  };
  // A tool call ends the model's reasoning block without ending the stream.
  // The buffer is what tells the presence label reasoning is live, so it has
  // to drop here or the label never leaves "Thinking" after a tool.
  const clearReasoning = (threadId: string) => {
    const pending = deltaBuffer.current.get(threadId);
    if (pending) delete pending.reasoning; // "" still means that stream kind arrived
    setStream((prev) => {
      if (!(threadId in prev.reasoning)) return prev;
      const { [threadId]: _done, ...reasoning } = prev.reasoning;
      return { ...prev, reasoning };
    });
  };
  // A row that doesn't settle the reply moves both visible and pending text to the new tail.
  const retargetStream = (threadId: string, fromTail: string, toTail: string) => {
    const pending = deltaBuffer.current.get(threadId);
    if (pending?.tail === fromTail) pending.tail = toTail;
    setStream((prev) => retargetStreamTurn(prev, threadId, fromTail, toTail));
  };
  const markTurnSignal = (threadId: string, event: TurnEvent, bot?: Bot, tail?: string) => {
    setStream((prev) => {
      const reply = prev.reveal?.[threadId];
      const next = nextStreamState(prev, threadId, event);
      if (!reply?.cached || bot?.threadId !== threadId || !liveReply(prev, threadId, tail)) return next;
      const key = cached.state.bots.find((row) => row.threadId === threadId)?.dispatchKey;
      if (key && bot.dispatchKey && key !== bot.dispatchKey) return next;
      return { ...prev, signal: next.signal, reveal: { ...prev.reveal, [threadId]: { ...reply, ended: false } } };
    });
  };
  const streamTails = useRef<Record<string, string>>({});
  const liveTurns = useRef<Record<string, string>>({});
  const sameBotReplyThreads = useRef(new Set<string>());
  const noteCallSend = (threadId: string, row: Message) => {
    if (row.role !== "user" || row.kind !== "text" || row.queued || row.placeholder || isVoiceLine(row)) return;
    if (row.sendId?.startsWith(SAME_BOT_SEND_PREFIX)) sameBotReplyThreads.current.add(threadId);
    else if (!row.steered) sameBotReplyThreads.current.delete(threadId);
  };
  const [origins, updateOrigin] = useReducer(nextTurnOrigins, {});
  const originsRef = useRef(origins);
  originsRef.current = origins;
  const turnOrigin = useCallback((threadId: string) => turnStart(origins[threadId]), [origins]);
  turnOriginRef.current = turnOrigin;
  useLayoutEffect(() => {
    for (const listener of stateListeners.current) listener(stateRef.current);
  }, [state, origins]);
  // Not stateRef: it waits for a drawing, and a replay hands on many frames before one.
  const lastMessageIdFor = (threadId: string): string => {
    if (streamTails.current[threadId]) return streamTails.current[threadId];
    const bot = latest.current.bots.find((candidate) => candidate.threadId === threadId);
    if (bot) return visibleMessages(bot).at(-1)?.id ?? "";
    const group = latest.current.groups.find((candidate) => candidate.threadId === threadId);
    return withoutNotices(group?.messages ?? []).at(-1)?.id ?? "";
  };
  peerTail.current = (threadId) => lastMessageIdFor(threadId) || undefined;
  const noteStreamTail = (threadId: string, messageId?: string) => {
    if (!threadId || !messageId) return;
    streamTails.current = rememberStreamTail(streamTails.current, threadId, messageId);
  };
  const appendStreamRow = (threadId: string, message: Message, workerPermissions?: Message[], imported?: boolean) => {
    const receiving = imported ? stateRef.current.bots.find(bot => bot.threadId === threadId) : undefined;
    peerPreviews.row(threadId, message, lastMessageIdFor(threadId) || undefined, imported, Boolean(receiving?.activeLeafId && receiving.activeLeafId !== message.id));
    noteCallSend(threadId, message);
    if (imported) {
      rawDispatch({ type: "messageAdded", threadId, message, workerPermissions, imported });
      return;
    }
    const carriesStream = workerEvent(message) || isVoiceLine(message) || message.quick?.state === "answer" ||
      (message.kind === "activity" && message.tool?.ok === undefined) || carriesReply(message) ||
      // a bot beside the main one, or a line for it, leaves the main bot's live text alone
      message.roomReplyId || (message.role === "user" && latest.current.groups.some((group) => group.threadId === threadId && mainSpeakerId(group)));
    const fromTail = carriesStream ? lastMessageIdFor(threadId) : undefined;
    rawDispatch({ type: "messageAdded", threadId, message, workerPermissions });
    noteStreamTail(threadId, message.id);
    if (fromTail !== undefined && fromTail !== message.id) retargetStream(threadId, fromTail, message.id);
  };
  const receiveSend = (threadId: string, message: Message) => {
    if (!listCurrent.current) awaitingEcho.current.set(message.id, message);
    const tail = lastMessageIdFor(threadId);
    if (carriesReply(message) && (tail === (message.parentId ?? "") || tail === streamAnchor(message.sentAfterId)?.tail)) appendStreamRow(threadId, message);
    else rawDispatch({ type: "messageAdded", threadId, message });
  };
  // With a frame time, live text types out; without one (turn end, a window
  // shown again, history, replays) everything buffered lands at once.
  const flushDeltas = (now?: number) => {
    if (deltaFlush.current !== null) {
      cancelAnimationFrame(deltaFlush.current);
      deltaFlush.current = null;
    }
    const buf = deltaBuffer.current;
    if (buf.size === 0) return;
    const entries: [string, PendingDeltas][] = [];
    const paragraphs = loadReplyStyle() === "paragraphs";
    for (const [threadId, d] of buf) {
      const step = paragraphs || now === undefined || !d.streaming || !d.ramps ? null : revealStream(d.streaming, d.ramps, now);
      if (step?.rest) {
        buf.set(threadId, { tail: d.tail, streaming: step.rest, ramps: step.ramps, replyTurnId: d.replyTurnId });
        if (step.shown || d.reasoning !== undefined) entries.push([threadId, { ...d, streaming: step.shown }]);
      } else {
        buf.delete(threadId);
        entries.push([threadId, d]);
      }
    }
    // Read now: rows later in the same replay turn move the tail before React runs the update.
    const current = entries.filter(([threadId, d]) => d.tail === lastMessageIdFor(threadId));
    if (current.length) {
      setStream((prev) => {
        let next = prev;
        for (const [threadId, d] of current) {
          next = writeStreamDelta(next, threadId, d, currentTurnId(next, threadId, d.tail));
          if (paragraphs && d.streaming !== undefined) {
            const whole = now === undefined || document.visibilityState !== "visible" || !(threadId in liveTurns.current);
            next = {
              ...next,
              reveal: { ...next.reveal, [threadId]: { whole: whole ? next.streaming[threadId].length : (next.reveal?.[threadId]?.whole ?? 0) } },
            };
          }
        }
        return next;
      });
    }
    if (buf.size) scheduleDeltaFlush();
    releaseSettled();
  };
  // Stop: each thread's next frame lands its text whole, other threads keep typing.
  const landTyping = (threadIds: readonly (string | null | undefined)[]) => {
    for (const threadId of threadIds) {
      const pending = threadId ? deltaBuffer.current.get(threadId) : undefined;
      if (threadId && pending?.ramps) deltaBuffer.current.set(threadId, { ...pending, ramps: undefined });
    }
  };
  const scheduleDeltaFlush = () => {
    if (deltaFlush.current !== null) return;
    deltaFlush.current = requestAnimationFrame(() => {
      deltaFlush.current = null;
      flushDeltas(loadReplyStyle() === "live" && reducedMotion() ? undefined : performance.now());
    });
  };

  const errorBanner = useMemo(() => createErrorBanner((message, raw) => rawDispatch({ type: "error", message, raw }), (id) => {
    const roomId = joinedRoomIdOf(id);
    return roomId !== null ? holdsJoinedRoom(roomId) : hasChat(latest.current, id) && !latest.current.bots.some((bot) => bot.id === id && bot.hidden);
  }), []);
  useLayoutEffect(() => errorBanner.openChat(state.selectedId), [errorBanner, state.selectedId]);
  useLayoutEffect(() => errorBanner.chatsChanged(), [errorBanner, state.bots, state.groups]);
  useEffect(() => watchJoinedRooms(errorBanner.chatsChanged), [errorBanner]);
  useEffect(() => () => errorBanner.dispose(), [errorBanner]);

  const botPatchQueue = useMemo(
    () =>
      createBotPatchQueue({
        send: async (botId, patch, signal) => {
          const saved = savingBotFields(botId, patch);
          const result: { bot: BotAnnouncement } = await api(`/api/bots/${botId}`, {
            method: "PATCH",
            body: JSON.stringify(patch),
            signal,
          });
          if (result.bot) saved();
          return result.bot;
        },
        reconcile: async (botId, signal) => {
          const { bots }: { bots: BotAnnouncement[] } = await api("/api/bots?messages=0", { signal });
          return bots.find((candidate) => candidate.id === botId) ?? null;
        },
        onAuthoritative: (bot, optimisticOverlay) => {
          rawDispatch({ type: "botPatched", bot: { ...bot, ...optimisticOverlay } });
        },
        onError: errorBanner.show,
      }),
    [errorBanner],
  );

  const groupPatchQueue = useMemo(
    () =>
      createBotPatchQueue<Partial<Group> & { id: string }, GroupUpdatePatch>({
        separate: true,
        send: async (groupId, { removeMemberId, ...patch }, signal) => {
          const renamed = patch.name !== undefined && savingGroupName(groupId, patch.name);
          const { group }: { group?: Group } = await api(`/api/groups/${groupId}`, {
            method: "PATCH",
            body: JSON.stringify(removeMemberId ? { removeMemberId } : patch),
            signal,
          });
          if (group && renamed) renamed();
          if (group && patch.bulletin !== undefined) bulletinSaved(groupId, patch.bulletin);
          return group;
        },
        reconcile: async (groupId, signal) => {
          const { groups }: { groups: Group[] } = await api("/api/bots?messages=0", { signal });
          return groups.find((candidate) => candidate.id === groupId) ?? null;
        },
        onAuthoritative: (group, optimisticOverlay) => {
          rawDispatch({ type: "groupPatched", group: { ...group, ...optimisticOverlay } });
        },
        onError: errorBanner.show,
      }),
    [errorBanner],
  );

  /** A row from the PC with the changes made here that it has not got yet, so an answer to something else never takes them off the screen. */
  const withChanges = useMemo(() => ({
    bot: <Row extends Partial<Bot> & { id: string }>(row: Row): Row => {
      const picks = modelPicks.current.get(row.id);
      if (picks && row.modelSelection) picks.taken = row.pendingModelSelection ?? row.modelSelection;
      const waits = row.modelSelection && picks?.waits;
      return { ...row, ...(picks && row.modelSelection && { modelTaken: picks.taken }), ...(waits && !waits.place?.doneElsewhere?.() && withModelPick(row, waits.selection)), ...botPatchQueue.overlayFor(row.id, row) };
    },
    group: <Row extends { id: string }>(row: Row): Row => ({ ...row, ...groupPatchQueue.overlayFor(row.id) }),
  }), [botPatchQueue, groupPatchQueue]);

  const closed = useRef(false);
  const stops = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    // A correction waiting in another tab has no storage entry to take back.
    if (window.BroadcastChannel) {
      stops.current = new BroadcastChannel("wink-stop");
      stops.current.onmessage = ({ data }) => botPatchQueue.dropCorrections(data);
    }
    // StrictMode's dev probe runs this cleanup once against the same memoized
    // queue; revive undoes it so profile saves survive development mounts.
    const queues = [botPatchQueue, groupPatchQueue];
    closed.current = false;
    for (const queue of queues) queue.revive();
    return () => {
      closed.current = true;
      stops.current?.close();
      stops.current = null;
      for (const queue of queues) queue.dispose();
    };
  }, [botPatchQueue, groupPatchQueue]);

  const reactions = useRef(new Map<string, { threadId: string; messageId: string; emoji: string; on: boolean; saved: boolean; frame?: Message; tail: Promise<void> }>());
  const dispatch = useMemo(() => {
    const applySettlement = (threadId: string, cardId: string, message?: Message, answer?: Message) => {
      const closed = message?.id === cardId && Boolean(message.card?.dismissed || message.card?.answered);
      const linked = answer?.answersCard === cardId;
      if (closed) rawDispatch({ type: "messagePatched", threadId, message });
      if (linked) rawDispatch({ type: "messageAdded", threadId, message: answer, keepLeaf: true });
      return closed ? "card" : linked ? "answer" : false;
    };
    // 409: the question settled elsewhere (a screen that missed the close), so show its row and send nothing
    const stillOpen = async (res: Response, threadId: string | undefined) => {
      if (res.status !== 409) return true;
      const { message, answer } = await res.json().catch(() => ({}));
      if (message && threadId) rawDispatch({ type: "messagePatched", threadId, message });
      if (threadId && message && answer?.answersCard === message.id) rawDispatch({ type: "messageAdded", threadId, message: answer, keepLeaf: true });
      return false;
    };

    // card persistence; the route is optional server-side, so only a 409 holds the answer back
    const persistCard = (botId: string, messageId: string, patch: Partial<OptionCardData>) => {
      const threadId = stateRef.current.bots.find((b) => b.id === botId)?.threadId;
      const saving = fetch(`/api/bots/${botId}/cards/${messageId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      }).then((res) => stillOpen(res, threadId), () => true);
      void holdReload(saving);
      return saving;
    };

    const persistGroupCard = (groupId: string, messageId: string, patch: Partial<OptionCardData>) => {
      const threadId = stateRef.current.groups.find((g) => g.id === groupId)?.threadId;
      const saving = fetch(`/api/groups/${groupId}/cards/${messageId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      }).then((res) => stillOpen(res, threadId), () => true);
      void holdReload(saving);
      return saving;
    };

    /** Waiting lines a Stop or an edit took out of the queue go back into the box. */
    const takeReturned = (botId: string, body: any) => {
      const returned: Array<{ threadId: string; queueId: string; sendId?: string; text: string; replyToId?: string; pasted?: Array<[number, number]>; peerPicks?: MentionPick[] }> =
        Array.isArray(body?.returned) ? body.returned : [];
      for (const threadId of new Set(returned.map((send) => send.threadId))) {
        const sends = returned.filter((send) => send.threadId === threadId);
        // a queue.cancelled frame can empty pendingQueued first, so the quote comes from the send itself
        const held = [...(stateRef.current.pendingQueued[threadId] ?? []), ...sends];
        const restored = sends.filter((send) => !send.sendId || !postingBotSends.current.get(send.sendId)?.point).map((send) => ({
          replyToId: held.find((entry) => entry.queueId === send.queueId)?.replyToId,
          ...returnedQueuedDraft(send),
        }));
        for (const send of sends) {
          cardAnswerGate.current.cancel(send);
          rawDispatch({ type: "cancelQueued", botId, threadId, queueId: send.queueId });
          returnLineEdit(botDraftId(botId, threadId), threadId, send);
        }
        returnSendsToComposer(botDraftId(botId, threadId), threadId, restored);
      }
      return returned;
    };

    const cancelSearchForTaskSwitch = (id: string, threadId: string) => {
      const landing = searchLanding.current;
      if (landing?.id !== id || landing.threadId === threadId) return;
      landing.request.abort();
      searchLanding.current = null;
    };

    const postLine = (queue: typeof botPatchQueue | typeof groupPatchQueue, owner: string, id: string, post: () => Promise<any>, kept?: KeptAction) => {
      let started = false;
      let waiting = false;
      const request = queue.inTurn(owner, () => {
        started = true;
        if (waiting && kept) {
          if (endedElsewhere(id)) return Promise.resolve({ withdrawn: true });
          keepSend(kept);
        }
        return post();
      }, id, kept && { id, behind: [], waiting: () => linkDown() || (needsClaim(id) && !!unconfirmedSend(id)) });
      // A save can keep even a first try here. Only then does another window need to know it has not left.
      if (!started && kept) waiting = keepSend(kept, { posted: false });
      return request;
    };
    const resumeLanes = () => {
      botPatchQueue.resume();
      groupPatchQueue.resume();
    };
    /** Keeps a line until the link is back. False: storage has no room, so nothing is held. */
    const holdSend = (action: KeptAction, posted: boolean): boolean => {
      const { sendId, keep } = action;
      const known = waitingSends.current.get(sendId);
      const held = known ?? { action, posted };
      if (!known && !keepSend(action, held)) return false;
      if (joined.current.delete(sendId) && known) keepSend(action, held);
      waitingSends.current.set(sendId, held);
      if (!known && keep.attachments) void holdReload(keepWaitingFiles(keep.attachments));
      paintWaiting(held);
      return true;
    };
    /** The line has its end. `keep`: the composer takes over the uploads, or a Not sent line the stored files. */
    const endLine = (draftId: string, sendId: string, keep?: "uploads" | "files") => {
      if (closed.current) return;
      const held = waitingSends.current.get(sendId);
      waitingSends.current.delete(sendId);
      joined.current.delete(sendId);
      if (keep !== "files" && held?.action.keep.attachments) dropWaitingFiles(held.action.keep.attachments, keep === "uploads");
      const stored = !hasLineLocks || held ? unconfirmedSend(sendId) : undefined;
      if (stored?.sending.withdrawn && !withdrawals.current.has(sendId)) {
        if (needsClaim(sendId)) return;
        withdrawals.current.set(sendId, { draftId, threadId: stored.threadId, sendId, botId: stored.sending.botId!, saved: true });
      }
      // one taken back stays this window's until the PC has heard that
      if (!withdrawals.current.has(sendId)) confirmUnconfirmedSend(draftId, sendId);
      resumeLanes();
    };
    /** Drops what another tab has ended. It has seen to the files, and a request that runs has its own end. */
    const dropEnded = (threadId: string) => {
      for (const [id, back] of withdrawals.current) {
        if (back.threadId === threadId && back.saved && unconfirmedSend(id, true) === null) withdrawals.current.delete(id);
      }
      for (const { action: { threadId: chat, sendId, keep }, posted } of waitingSends.current.values()) {
        if (chat !== threadId || !endedElsewhere(sendId)) continue;
        if (posted && goingOut.current.get(threadId) === sendId && unconfirmedSend(sendId) === null) continue;
        endLine(keep.draftId, sendId, "files");
        const posting = postingBotSends.current.get(sendId);
        if (posting) posting.takenBack = true;
        posting?.cut.abort();
        rawDispatch({ type: "sendRejected", threadId, sendId });
        keep.onEnded?.();
      }
    };
    /** Tells the PC about a line taken back; storage keeps that until the PC has answered. */
    const takeBack = async (back: Withdrawal) => {
      const { draftId, threadId, sendId, botId } = back;
      const link = (back.asked = liveLinks.current);
      const cut = new AbortController();
      keptPosts.current.add(cut);
      const request = api(`/api/bots/${botId}/queue/${sendId}`, { method: "DELETE", signal: cut.signal })
        .catch((error) => (error?.status === 404 ? {} : undefined));
      resumeLanes();
      const body = await request;
      keptPosts.current.delete(cut);
      const found = body && !body.running ? undefined : await recoverSend(stateRef.current, threadId, sendId);
      if (body) {
        withdrawals.current.delete(sendId);
        confirmUnconfirmedSend(draftId, sendId);
        sendWaitingRef.current();
        if (body.send) cardAnswerGate.current.cancel(body.send);
        // too late: it runs, so it is an ordinary sent line
        if (found?.accepted) rawDispatch({ type: "messageAdded", threadId, message: found.accepted });
      } else if (!found?.reached && link === liveLinks.current) loseLiveRef.current?.();
    };
    /** A try is over. If nobody answered on the `link` that is still open, that link is gone too: its reopening sends the line again. */
    const sendEnded = (threadId: string, sendId: string, link: number) => {
      if (goingOut.current.get(threadId) === sendId) goingOut.current.delete(threadId);
      if (waitingSends.current.has(sendId) && link === liveLinks.current) return loseLiveRef.current?.();
      sendWaitingRef.current();
    };
    const lineStopped = (sendId: string) => {
      const first = unanswered.current.get(sendId);
      const held = waitingSends.current.get(sendId)?.action;
      const draftId = first?.draftId ?? held?.keep.draftId;
      const threadId = first?.threadId ?? held?.threadId;
      if (!draftId || !threadId) return;
      unanswered.current.delete(sendId);
      endLine(draftId, sendId);
      sendEnded(threadId, sendId, liveLinks.current);
    };
    const joinsTurn = (action: KeptAction) => {
      const { threadId, sendId } = action;
      joined.current.add(sendId);
      if (hasLineLocks) keepSend(action, waitingSends.current.get(sendId), true);
      // A second line leaving the offline queue may see the first one's optimistic busy before a turn exists.
      if (action.type === "send" && action.resend && !stateRef.current.bots.find((bot) => bot.id === action.botId)?.workingThreadId) return;
      if (goingOut.current.get(threadId) === sendId) goingOut.current.delete(threadId);
      void sendNextWaiting(threadId);
    };
    const sendRoomLine = async (held: WaitingSend, action: Extract<KeptAction, { type: "sendRoom" }>): Promise<void> => {
      const { threadId, sendId, text, replyToId, mentionIds, mentionAt, questionId, fileIds, keep } = action;
      const chips = keep.attachments ?? [];
      const link = liveLinks.current;
      const cut = new AbortController();
      goingOut.current.set(threadId, sendId);
      keptPosts.current.add(cut);
      await loadWaitingFiles(chips);
      const files = waitingFiles(chips);
      // the file ids are fixed before the first POST: every later try must match it
      const ready = (ids: string[]) => {
        if (!waitingSends.current.has(sendId)) return false;
        held.posted = true;
        held.action = { ...action, fileIds: ids };
        keepSend(held.action, held);
        return true;
      };
      const problem: RoomProblem | null = fileIds || files.length === chips.length
        ? await holdReload(sendToRoom(threadId, text, fileIds ? [] : files, sendId, replyToId, mentionIds, { ready, fileIds, signal: cut.signal }, questionId, mentionAt))
        : { key: "teamRoom.sendFailed" };
      keptPosts.current.delete(cut);
      if (waitingSends.current.has(sendId) && !(problem?.lost && (linkDown() || !problem.reached))) {
        endLine(keep.draftId, sendId);
        const drop = () => rawDispatch({ type: "sendRejected", threadId, sendId });
        if (!problem) {
          const roomId = joinedRoomIdOf(keep.draftId);
          if (roomId) void readJoinedRoom(roomId).then(drop);
          else drop();
        }
        else {
          drop();
          returnRoomLine(keep.draftId, { ...action, picks: keep.picks }, chips, files);
          const group = latest.current.groups.find((row) => groupDraftId(row) === keep.draftId);
          errorBanner.show(t(problem.key, problem.vars), group?.id ?? keep.draftId);
        }
      }
      sendEnded(threadId, sendId, link);
    };
    const rowOf = (action: ChangeAction): Record<string, unknown> | undefined => {
      if (action.type === "patchGroup") {
        const group = latest.current.groups.find((candidate) => candidate.id === action.groupId);
        return group && { ...group };
      }
      const bot = latest.current.bots.find((candidate) => candidate.id === action.botId);
      return bot && { ...bot, modelSelection: shownModelSelection(bot) };
    };
    const endChange = (id: string) => {
      if (closed.current) return;
      ownChanges.current.delete(id);
      keepWaitingChange(id);
      letLineGo(id);
    };
    const earlierLines = (row: string, chat?: string) => unconfirmedSends().flatMap(({ send: { sending, sendId, threadId } }) =>
      (sending.groupId ?? sending.botId) === row && (!chat || chat === threadId) && !sending.joined ? [sendId] : []);
    /** Work already in this lane keeps its own place. A peer may finish its part or close and leave it here. */
    const waitsFor = (behind: string[]) => {
      if (!behind.length) return false;
      const changes = changesKept();
      const lines = unconfirmedSends();
      return behind.some((id) => {
        if (joined.current.has(id) || withdrawals.current.get(id)?.asked === liveLinks.current) return false;
        if (isMine(id)) return true;
        if (changes[id] && ownChanges.current.has(id)) return !ownChanges.current.get(id);
        // A reload needs the order even on plain HTTP, where live tabs cannot wait for each other's locks.
        return canFollowLine(id) && (changes[id] || lines.some(({ send }) => send.sendId === id && !send.sending.joined));
      });
    };
    /** Writes a change down until the PC has answered it, so the next page can go on with it. */
    const keepChange = (action: ChangeAction): LanePlace | undefined => {
      const row = rowOf(action);
      if (!row) return;
      const threadId = String(row.threadId);
      const owner = changedRow(action);
      const changes = changesKept();
      const earlier = Object.keys(changes).filter((id) => changedRow(changes[id]!.action) === owner);
      const fields = Object.keys(changedFields(action));
      if (hasLineLocks && fields.length) setPeerChanges((old) => old.length ? old.filter((change) =>
        changedRow(change) !== owner || !fields.some((field) => field in changedFields(change))) : old);
      const edit = action.type === "updateBot" && !action.keptAs ? action : undefined;
      const name = `${edit?.botId} ${fields}`;
      const newest = newestEdit.current;
      // a typed text is one edit for every key: those that leave together are kept once, unless a line was sent between them
      const lines = action.keptAs ? [] : earlierLines(owner);
      if (edit && newest?.name === name && earlier.at(-1) === newest.place.id && !needsClaim(newest.place.id) && botPatchQueue.merges(edit.botId)) {
        const saved = changes[newest.place.id]!;
        if (!saved.lines && lines.every((sendId) => saved.behind.includes(sendId))) {
          // Finishing an earlier line between keystrokes does not give this edit a second place.
          keepWaitingChange(newest.place.id, { ...saved, action });
          return { ...newest.place, ended: undefined };
        }
      }
      const id = action.keptAs ?? crypto.randomUUID();
      const before = action.keptAs ? earlier.slice(0, earlier.indexOf(id)) : earlier;
      const behind = action.keptAs ? changes[id]!.behind : [...lines, ...before];
      ownChanges.current.set(id, true);
      if (!action.keptAs) {
        void claimLine(id);
        const was = Object.fromEntries(fields.map((field) => [field, row[field]]));
        // An earlier change may fail, or reach the PC before this window sees it.
        const prior: Record<string, unknown[]> = {};
        for (const key of before) {
          const earlier = changes[key]!;
          const patch = changedFields(earlier.action);
          for (const field of fields) if (field in patch) (prior[field] ??= []).push(earlier.was[field], patch[field]);
        }
        keepWaitingChange(id, { action, was, prior: Object.keys(prior).length ? prior : undefined, threadId, behind } satisfies WaitingChange);
      }
      const order = action.keptAs ? [...new Set([...behind, ...before])] : behind;
      // A save taken from another tab must not merge into a pending save here that may be refused.
      const waits = action.keptAs && liveChange(id) ? order : order.filter((prior) => !ownChanges.current.get(prior) || needsClaim(prior));
      const doneElsewhere = () => (!hasLineLocks || needsClaim(id)) && changeEnded(id);
      const place = { id, behind: waits, waiting: () => linkDown("change") || (needsClaim(id) && !changeEnded(id)) || waitsFor(waits), doneElsewhere, ended: () => endChange(id) };
      newestEdit.current = edit ? { name, place } : null;
      return place;
    };
    /** Check each change against what the earlier ones leave, including those another window took. */
    const resumeChanges = () => {
      const rows = new Map<string, Record<string, unknown>>();
      for (const [id, { action, was, prior }] of keptChanges()) {
        const owner = changedRow(action);
        const now = rows.get(owner) ?? rowOf(action);
        const fields = changedFields(action);
        const mine = ownChanges.current.get(id) === false;
        // A live tab may have missed an earlier save. On reload, keep a newer value from another device.
        if (!now || (!liveChange(id) && Object.keys(fields).some((field) => ![was[field], ...(prior?.[field] ?? [])].some((value) => inOrder(value) === inOrder(now[field]))))) {
          if (mine) endChange(id);
          continue;
        }
        rows.set(owner, { ...now, ...fields });
        if (!mine) continue;
        // the Switch it was made for ended with its page
        if (action.type === "setModel") delete action.holdForSwitch;
        wrapped({ ...action, keptAs: id });
      }
    };
    const sendNextWaiting = async (threadId: string): Promise<void> => {
      dropEnded(threadId);
      if (!stateRef.current.hydrated || linkDown()) return;
      for (const back of withdrawals.current.values()) if (back.threadId === threadId && back.asked !== liveLinks.current && !needsClaim(back.sendId)) void takeBack(back);
      if (goingOut.current.has(threadId)) return;
      const held = [...waitingSends.current.values()].filter(({ action }) => action.threadId === threadId && !joined.current.has(action.sendId))
        .sort((a, b) => (a.action.sendSeq ?? 0) - (b.action.sendSeq ?? 0) || (a.action.actedAt ?? 0) - (b.action.actedAt ?? 0))
        .find(({ action, preview }) => !preview && !(needsClaim(action.sendId) && unconfirmedSend(action.sendId)) && !waitsFor(action.keep.behind ?? []));
      if (!held) return;
      const { action } = held;
      if ([...unanswered.current].some(([id, first]) => !joined.current.has(id) && first.threadId === threadId && (first.sendSeq ?? 0) < (action.sendSeq ?? 0))) return;
      if (keptChanges().some(([id, { lines }]) => !ownChanges.current.get(id) && lines?.includes(action.sendId))) return;
      if (action.type === "sendRoom") return sendRoomLine(held, action);
      const { sendId, keep } = action;
      const { bots, groups } = stateRef.current;
      const owner = action.type === "send" ? bots.find((bot) => bot.id === action.botId) : groups.find((group) => group.id === action.groupId);
      const landed = owner?.threadId === threadId && owner.messages.some((message) => message.sendId === sendId);
      const link = liveLinks.current;
      const drop = (kept?: "uploads" | "files") => {
        endLine(keep.draftId, sendId, kept);
        rawDispatch({ type: "sendRejected", threadId, sendId });
      };
      if (landed || !owner) {
        if (!landed) held.action.onError?.();
        drop(landed ? undefined : "files");
        return sendWaitingRef.current();
      }
      goingOut.current.set(threadId, sendId);
      if (needsUpload(held.action.keep.attachments)) {
        const files = held.action.keep.attachments!;
        await loadWaitingFiles(files);
        const { chips, failed } = await holdReload(uploadWaitingFiles(files));
        const sameLink = () => link === liveLinks.current && !linkDown();
        // a file can fail alone: only a PC that answers nothing else either is out of reach
        const refused = failed === "refused" || (failed === "unreachable" && sameLink() && (await recoverSend(stateRef.current, threadId, sendId)).reached && sameLink());
        dropEnded(threadId);
        // taken back while its file was on the way
        if (!waitingSends.current.has(sendId)) return sendEnded(threadId, sendId, link);
        if (refused) {
          // the box may have another line already: then this one is Not sent, and keeps its own files
          const taken = boxInUse(keep.draftId);
          if (taken) {
            keep.onUploaded?.(action.text, chips);
            action.onError?.();
          }
          drop(taken ? "files" : "uploads");
          if (!taken) returnSendsToComposer(keep.draftId, threadId, [{ text: keep.text, attachments: chips, pasted: keep.pasted, requestText: action.text, replyToId: action.replyToId, mentionIds: action.mentionIds, mentionAt: action.mentionAt, picks: keep.picks }]);
          keep.onEnded?.();
          return sendEnded(threadId, sendId, link);
        }
        // the text is fixed before the first POST: every later try must match it
        const text = failed ? held.action.text : composeMessage(keep.text, chips);
        held.action = { ...held.action, text, keep: { ...keep, attachments: chips, attached: boxFiles(chips) } };
        if (failed) {
          keepSend(held.action, held);
          return sendEnded(threadId, sendId, link);
        }
        keep.onUploaded?.(text, chips);
      }
      // from here on the PC may have it, so storage says so before the request starts
      const { posted } = held;
      held.posted = true;
      if ((!posted || held.action !== action) && !keepSend(held.action, held)) keepSend(action, held);
      // a line that was shown waiting lands where it waited, below what arrived meanwhile
      const waited = stateRef.current.acceptedSends[threadId]?.some((entry) => entry.sendId === sendId && entry.waiting);
      const next = { ...held.action, resend: true as const };
      if (waited) next.actedAt = next.sendSeq = next.sentAfterId = undefined;
      wrapped(next);
    };
    sendWaitingRef.current = () => {
      if (closed.current) return;
      saveEnds();
      if (stateRef.current.hydrated && !linkDown("change") && leftChanges().length) resumeChanges();
      resumeLanes();
      const lines = [...[...waitingSends.current.values()].map(({ action }) => action), ...withdrawals.current.values()];
      for (const threadId of new Set(lines.map((line) => line.threadId))) void sendNextWaiting(threadId);
    };

    const stopWaiting = (threadId: string) => {
      const lines = unconfirmedSends().filter(({ send }) => send.threadId === threadId && send.sending.unsent &&
        !(stateRef.current.acceptedSends[threadId] ?? []).some((entry) => entry.sendId === send.sendId && entry.kind === "thinking"));
      if (!lines.length) return;
      const drafts = lines.map(({ draftId, send }) => {
        const { sendId, text, requestText, replyToId, pasted, mentionIds, mentionAt, sending } = send;
        const draft = takeQueuedDraft(sendId) ?? { text, pasted, attachments: sending.attachments ?? [] };
        confirmUnconfirmedSend(draftId, sendId);
        rawDispatch({ type: "sendRejected", threadId, sendId });
        return { ...draft, requestText, replyToId, mentionIds, mentionAt, picks: send.picks };
      });
      returnSendsToComposer(lines[0]!.draftId, threadId, drafts);
      dropEnded(threadId);
    };
    const editPath = (botId: string, messageId: string) => `/api/bots/${botId}/messages/${messageId}/edit`;
    const wrapped: React.Dispatch<Action> = (dispatched) => {
      const chat = latest.current.selectedId;
      const showError = (cause: unknown) => errorBanner.show(cause, chat);
      if (dispatched.type === "error" && dispatched.message !== null) return showError(dispatched.message);
      if (dispatched.type === "cancelEdit") {
        cancelPress(editPath(dispatched.botId, dispatched.messageId));
        return botPatchQueue.dropCorrections(dispatched.botId, dispatched.messageId);
      }
      if (dispatched.type === "editMessage" && !linkReady()) {
        const error = new ConnectionError();
        showError(error);
        return dispatched.onSettled?.(error);
      }
      if (dispatched.type === "olderMessages" && prependGroupArchive(dispatched)) return;
      if (dispatched.type === "notificationSwitchPending") {
        chatChoice.current++;
        const fresh = latest.current;
        if (fresh.hydrated && streamCurrent.current) {
          pendingNotificationSwitch.current = null;
          switchToNotificationThread(wrapped, dispatched.target, fresh);
          dispatched.onCurrent?.(fresh);
        } else pendingNotificationSwitch.current = dispatched;
        return;
      }
      if (dispatched.type === "switchTask" || dispatched.type === "switchGroupTask") pendingNotificationSwitch.current = null;
      if (dispatched.type === "groupPatched") return rawDispatch({ ...dispatched, group: withChanges.group(dispatched.group) });
      if (dispatched.type === "botPatched") return rawDispatch({ ...dispatched, bot: withChanges.bot(dispatched.bot) });
      if (dispatched.type === "taskSwitched") return rawDispatch({ ...dispatched, bot: withChanges.bot(dispatched.bot) });
      // a line this window holds is taken back one way, also after it has left "waiting"
      if (dispatched.type === "cancelQueued" && (waitingSends.current.has(dispatched.queueId) || unconfirmedSend(dispatched.queueId)?.sending.unsent)) {
        return wrapped({ type: "cancelWaiting", threadId: dispatched.threadId, sendId: dispatched.queueId });
      }
      if (dispatched.type === "cancelWaiting") {
        const { threadId, sendId, heard } = dispatched;
        const held = waitingSends.current.get(sendId);
        const posting = postingBotSends.current.get(sendId);
        const action = held?.action ?? posting?.action;
        if (!action && !heard) {
          const line = unconfirmedSends().find(({ send }) => send.sendId === sendId && send.threadId === threadId && send.sending.unsent);
          if (line) {
            confirmUnconfirmedSend(line.draftId, sendId);
            if (line.send.sending.attachments) dropWaitingFiles(line.send.sending.attachments);
          }
          return;
        }
        // Stop puts the text back itself
        if (!action || (heard && posting?.stop)) return;
        const { draftId } = action.keep;
        const botId = action.type === "send" ? action.botId : undefined;
        // a group's line stands in the group once it is on its way
        if (!botId && goingOut.current.get(threadId) === sendId && held?.posted) return;
        const stored = hasLineLocks && !held?.preview ? null : unconfirmedSend(sendId);
        // without locks another tab may have sent it
        const posted = held?.posted || (stored !== null && !stored?.sending.unsent);
        if (botId && !heard && posted) {
          const back = { draftId, threadId, sendId, botId };
          withdrawals.current.set(sendId, { ...back, saved: keepWithdrawal(back) });
        }
        // a try that runs right now must not send it again
        if (posting) posting.takenBack = true;
        posting?.cut.abort();
        endLine(draftId, sendId);
        // a Stop in another window may still need its chips and quote here
        if (heard) postingBotSends.current.delete(sendId);
        else takeQueuedDraft(sendId);
        if (action.type === "sendGroup" && action.cardId) cardAnswerGate.current.release(threadId, action.cardId);
        rawDispatch({ type: "sendRejected", botId, threadId, sendId });
        action.keep.onEnded?.();
        return sendWaitingRef.current();
      }
      if (dispatched.type === "sendRoom") {
        const { threadId, sendId, posted, reached, onWaits } = dispatched;
        const behind = [...waitingSends.current.values()].some((held) => held.action.threadId === threadId);
        if (!behind && !dispatched.keep.attachments?.length && !joinedRoomIdOf(dispatched.keep.draftId)) return;
        if (reached && !behind && !linkDown()) return;
        if (!holdSend({ ...dispatched, ...reserveSend(sendStamps.current, threadId, Date.now(), 0, undefined, true) }, posted)) return letLineGo(sendId);
        onWaits?.();
        return void sendNextWaiting(threadId);
      }
      if (dispatched.type === "removeGroupBot") {
        const { groupId, botId } = dispatched;
        const group = stateRef.current.groups.find((g) => g.id === groupId);
        if (!group?.memberIds.includes(botId)) return;
        return wrapped({ type: "patchGroup", groupId, patch: { memberIds: group.memberIds.filter((id) => id !== botId) }, removeMemberId: botId });
      }
      const rawAction: Action = dispatched.type === "send" ? stampSend(stateRef.current, dispatched, sendStamps.current, shownRef.current) : dispatched.type === "sendGroup" ? stampGroupSend(stateRef.current, dispatched, sendStamps.current, shownRef.current) : dispatched;
      const action =
        (rawAction.type === "send" || rawAction.type === "sendGroup") && !rawAction.sendId
          ? { ...rawAction, sendId: crypto.randomUUID() }
          : rawAction.type === "interrupt" && rawAction.until === undefined
            ? { ...rawAction, until: Date.now() + STOP_HOLD_MS }
            : rawAction.type === "switchTask" && rawAction.generation === undefined
              ? { ...rawAction, generation: ++taskSwitchGeneration.current }
              : rawAction;
      const botBeforeUpdate =
        action.type === "updateBot" || action.type === "setModel"
          ? latest.current.bots.find((candidate) => candidate.id === action.botId)
          : undefined;
      const quizBeforeSend = (() => {
        if (action.type !== "send") return undefined;
        const bot = stateRef.current.bots.find((candidate) => candidate.id === action.botId);
        return bot ? openOnboardingCard(bot) : undefined;
      })();
      // Read before rawDispatch paints optimistic busy. A send onto an idle
      // bot starts a turn; a send onto a busy one steers the running turn and
      // must leave its signal and leftover stream buffers alone.
      const sendStartsTurnOn = (() => {
        if (action.type !== "send") return undefined;
        const bot = stateRef.current.bots.find((candidate) => candidate.id === action.botId);
        return bot && !bot.busy ? (action.threadId ?? bot.threadId) : undefined;
      })();
      if (action.type === "interrupt" && stateRef.current.stoppingBots[action.botId]) {
        action.onSettled?.();
        action.onFailure?.();
        return;
      }
      if (!claimCardAnswer(stateRef.current, action, cardAnswerGate.current)) return;
      if ((action.type === "interrupt" && !action.switchThreadId) || action.type === "interruptGroup") {
        const chat = action.type === "interrupt" ? stateRef.current.bots.find((bot) => bot.id === action.botId)
          : stateRef.current.groups.find((group) => group.id === action.groupId);
        if (chat) stopWaiting(chat.threadId);
      }
      const stoppingGroup: string[] = [];
      if (action.type === "interruptGroup") {
        const group = stateRef.current.groups.find((candidate) => candidate.id === action.groupId);
        for (const entry of group ? (stateRef.current.acceptedSends[group.threadId] ?? []) : []) {
          if (entry.kind !== "thinking" || !entry.posting) continue;
          cancelledSendsRef.current.add(entry.sendId);
          stoppingGroup.push(entry.sendId);
          groupPatchQueue.drop(action.groupId, entry.sendId);
        }
      }
      const kept = (action.type === "send" || action.type === "sendGroup") && action.keep ? action : undefined;
      if (!kept?.resend) trackAction(action, stateRef.current);
      if (kept?.keep && kept.sendId && !kept.resend) {
        const { sendId } = kept;
        const owner = kept.type === "send" ? kept.botId : kept.groupId;
        const threadId = kept.threadId ?? (kept.type === "send"
          ? stateRef.current.bots.find((bot) => bot.id === kept.botId)
          : stateRef.current.groups.find((group) => group.id === kept.groupId))?.threadId;
        const changes = keptChanges().filter(([, made]) => changedRow(made.action) === owner);
        const before = [...earlierLines(owner, threadId), ...changes.map(([id]) => id)];
        if (before.length) kept.keep = { ...kept.keep, behind: before };
        const { keep } = kept;
        for (const [id, made] of changes) {
          if (ownChanges.current.has(id)) keepWaitingChange(id, { ...made, lines: [...(made.lines ?? []), sendId] } satisfies WaitingChange);
        }
        const behind = waitsFor(before.filter((id) => !unanswered.current.has(id))) || [...waitingSends.current.values()].some((held) => held.action.threadId === threadId && !joined.current.has(held.action.sendId)) ||
          [...withdrawals.current.values()].some((back) => back.threadId === threadId && back.asked !== liveLinks.current) ||
          // a correction said on a call never passes what it corrects
          (sendId.startsWith(SAME_BOT_SEND_PREFIX) && [...unanswered.current.values()].some((first) => first.threadId === threadId));
        if (threadId && (behind || linkDown() || needsUpload(keep.attachments))) {
          if (holdSend({ ...kept, keep, sendId, threadId }, false)) void sendNextWaiting(threadId);
          else {
            letLineGo(sendId);
            if (kept.type === "sendGroup" && kept.cardId) cardAnswerGate.current.release(threadId, kept.cardId);
            if (linkDown()) showError(new ConnectionError());
            (keep.onNoRoom ?? keep.onStorageFailure ?? kept.onError)?.();
          }
          return;
        }
      }
      const place = action.type === "patchGroup" || action.type === "updateBot" || (action.type === "setModel" && !action.continueRefusal) ? keepChange(action) : undefined;
      if (action.type !== "cancelQueued" && action.type !== "deleteBot" && action.type !== "deleteGroup" && action.type !== "toggleReaction") rawDispatch(action);
      switch (action.type) {
        case "olderMessages": {
          const next = reducer(stateRef.current, action);
          if (next === stateRef.current) break;
          const bot = next.bots.find((candidate) => candidate.threadId === action.threadId);
          const messages = bot ? visibleMessages(bot) : next.groups.find((group) => group.threadId === action.threadId)?.messages ?? [];
          updateOrigin({ threadId: action.threadId, event: { type: "history", row: turnOriginRow(messages) } });
          break;
        }
        case "markRoutineRunSeen":
          if (seenPostsRef.current.has(action.runId)) break;
          seenPostsRef.current.add(action.runId);
          // A run already seen sends no frame; this answer is the only sign it settled.
          api(`/api/routine-runs/${action.runId}/seen`, { method: "POST" })
            .then((body) => {
              const seenAt = body?.run?.seenAt;
              if (typeof seenAt === "number") rawDispatch({ type: "routineRunSeen", runId: action.runId, seenAt });
            })
            .catch(showError)
            .finally(() => seenPostsRef.current.delete(action.runId));
          break;
        case "sendQueuedNow": {
          const bot = stateRef.current.bots.find((candidate) => candidate.id === action.botId);
          const pending = stateRef.current.pendingQueued[action.threadId]?.find((entry) => entry.queueId === action.queueId);
          const engine = stateRef.current.instances.find((instance) => instance.instanceId === bot?.modelSelection.instanceId);
          const canSendNow = engine?.capabilities?.queueing || engine?.capabilities?.interruptOnSend;
          if (!pending?.sendId || bot?.threadId !== action.threadId || (pending.reason !== "sync" && !canSendNow)) break;
          wrapped({
            type: "send", botId: action.botId, threadId: action.threadId, text: pending.text,
            sendId: pending.sendId, replyToId: pending.replyToId, queueId: pending.queueId, pasted: pending.pasted,
          });
          break;
        }
        case "cancelQueued": {
          void api(`/api/bots/${action.botId}/queue/${action.queueId}`, { method: "DELETE" }).then((body) => {
            if (!shouldDropQueueChip(body)) return;
            if (body.send) cardAnswerGate.current.cancel(body.send);
            rawDispatch({ type: "sendRejected", botId: action.botId, threadId: action.threadId, sendId: action.queueId });
            rawDispatch(action);
          }).catch(showError);
          break;
        }
        case "send": {
          const actedAt = action.actedAt;
          // persist through the existing card route so an older server that
          // does not auto-dismiss still hides the quiz on this client
          if (quizBeforeSend) persistCard(action.botId, quizBeforeSend.id, { dismissed: true });
          if (sendStartsTurnOn) clearStream(sendStartsTurnOn, "sent");
          const threadId =
            action.threadId ?? stateRef.current.bots.find((bot) => bot.id === action.botId)?.threadId;
          const sendId = action.sendId;
          if (!sendId) break;
          const keep = typeof threadId === "string" ? action.keep : undefined;
          const { pasted } = keep ?? action;
          const cut = new AbortController();
          const link = liveLinks.current;
          let held = false;
          let stored = Boolean(action.resend);
          if (keep) {
            if (!action.resend) {
              stored = keepSend({ ...action, sendId, threadId: threadId!, keep });
              unanswered.current.set(sendId, { threadId: threadId!, sendSeq: action.sendSeq, draftId: keep.draftId });
            }
          }
          cut.signal.addEventListener("abort", () => botPatchQueue.drop(action.botId, sendId));
          const pending: PostingSend = { cut, point: action.point, action: keep && { ...action, sendId, threadId: threadId!, keep } };
          const over = () => {
            if (!pending.takenBack && keep && stored && endedElsewhere(sendId)) {
              pending.takenBack = true;
              rawDispatch({ type: "sendRejected", botId: action.botId, threadId: threadId!, sendId });
            }
            return pending.takenBack;
          };
          postingBotSends.current.set(sendId, pending);
          let retainDraft = false;
          const restoreStopped = async (cancelled: boolean) => {
            if (typeof threadId !== "string") return false;
            const stopped = await pending.stop;
            if (stopped?.returned) return true;
            if (!stopped?.removed && !cancelled) return false;
            if (action.point) return true;
            returnSendsToComposer(botDraftId(action.botId, threadId), threadId, [
              { ...(takeQueuedDraft(sendId, { text: action.text, pasted }) ?? { text: keep?.text ?? action.text, pasted, attachments: [] }), requestText: action.text, replyToId: action.replyToId, mentionIds: action.mentionIds, mentionAt: action.mentionAt, picks: keep?.picks },
            ]);
            return true;
          };
          const origin = action.queueId && threadId ? originsRef.current[threadId] : undefined;
          const dispatchKey = action.queueId
            ? (origin?.active && origin.dispatchKey) || stateRef.current.bots.find(bot => bot.id === action.botId)?.dispatchKey || null
            : undefined;
          const post = () => {
            // the lost link cuts only what has left; the rest keeps its place
            pending.posted = true;
            if (keep) keptPosts.current.add(cut);
            const request = api(`/api/bots/${action.botId}/messages`, {
              method: "POST",
              signal: cut.signal,
              body: JSON.stringify({
                text: action.text,
                replyToId: action.replyToId,
                threadId,
                sendId,
                pasted,
                mentionIds: action.mentionIds,
                mentionAt: action.mentionAt,
                deliver: action.after ? "after" : undefined,
                queueId: action.queueId,
                cardId: action.cardId,
                shownQuestion: keep?.shownQuestion,
                answered: action.cardId && isLongPaste(action.text) && shownAnswer({ role: "user", kind: "text", text: action.text, answersCard: action.cardId }) === action.text
                  ? undefined : action.cardId && action.text,
                dispatchKey,
                actedAt,
                sendSeq: action.sendSeq,
                sentAfterId: action.sentAfterId,
                locale: activeLocale(),
              }),
            });
            // The turn can finish while the line waits for an earlier change.
            if (!sendStartsTurnOn && latest.current.bots.find((bot) => bot.id === action.botId)?.busy) {
              botPatchQueue.release(action.botId, sendId);
              if (pending.action && stored) joinsTurn(pending.action);
            }
            return request;
          };
          const settle = async (body: any) => {
            if (pending.takenBack) return;
            if (body?.withdrawn) {
              rawDispatch({ type: "sendRejected", botId: action.botId, threadId: threadId!, sendId });
              return action.onRejected?.(true);
            }
            if (action.queueId && !body?.queued && typeof threadId === "string") {
              rawDispatch({ type: "consumePendingQueued", threadId, queueId: action.queueId });
            }
            if (receiptRejectsAcceptedSend(body) || pending.stop) {
              if (typeof threadId === "string") {
                rawDispatch({ type: "sendRejected", botId: action.botId, threadId, sendId });
              }
              if (body?.message && typeof body.threadId === "string") {
                rawDispatch({ type: "messageAdded", threadId: body.threadId, message: body.message });
                if (action.point && body.message.sendId === sendId) return action.onAccepted?.();
              } else if (pending.stop || (keep && body?.cancelled === true)) {
                const deleted = body?.queued && typeof body.queueId === "string" &&
                  await api(`/api/bots/${action.botId}/queue/${body.queueId}${pending.stop ? "?stop=1" : ""}`, { method: "DELETE" }).catch(() => null);
                await restoreStopped(body?.cancelled === true || Boolean(deleted?.send));
              }
              action.onRejected?.(Boolean(pending.stop || body?.cancelled));
              return;
            }
            retainDraft = Boolean(body?.queued || body?.message?.quick);
            const settledThread =
              typeof body?.threadId === "string" ? body.threadId : threadId;
            if (body?.message && typeof body.threadId === "string") {
              receiveSend(body.threadId, body.message);
            }
            if (
              body?.queued &&
              typeof body.threadId === "string" &&
              typeof body.queueId === "string"
            ) {
              const accepted = stateRef.current.acceptedSends[threadId ?? body.threadId]?.find(
                (entry) => entry.sendId === sendId,
              );
              rawDispatch({
                type: "pendingQueued",
                promoted: body.queueId === action.queueId,
                threadId: body.threadId,
                queueId: body.queueId,
                text: action.text,
                pasted,
                turnModel: body.turnModel,
                // the server's sent time, not this window's clock
                at: typeof body.actedAt === "number" ? body.actedAt : accepted?.at ?? Date.now(),
                sendId,
                sendSeq: action.sendSeq,
                sentAfterId: body.sentAfterId !== undefined ? body.sentAfterId : action.sentAfterId,
                replyToId: action.replyToId,
                reason: body.reason === "sync" ? "sync" : undefined,
                waited: action.after || body.waited || undefined,
              });
              if (body.reason === "sync") rawDispatch({ type: "sendRejected", botId: action.botId, threadId: body.threadId, sendId });
            }
            if (typeof settledThread === "string") {
              rawDispatch({ type: "sendSettled", threadId: settledThread, sendId, queued: body?.queued === true || body?.idle === true, idleBot: body?.idle === true ? action.botId : undefined });
            }
            action.onAccepted?.();
          };
          const sending = postLine(botPatchQueue, action.botId, sendId, post, pending.action)
            .then(settle)
            .catch(async (error) => {
              if (over()) return;
              /** False: storage has no room for it, so it goes the way of a failed send. */
              const wait = () => (held = holdSend({ ...action, sendId, threadId: threadId!, keep: keep! }, true));
              const cutOff = keep && !pending.stop && (cut.signal.aborted || (error instanceof TypeError && linkDown()));
              if (cutOff && wait()) return;
              const recovery = threadId && !cutOff ? await recoverSend(stateRef.current, threadId, sendId, keep?.attachments ? undefined : action.text) : undefined;
              if (over()) return;
              const accepted = recovery?.accepted;
              if (accepted && typeof threadId === "string") {
                retainDraft = Boolean(accepted.quick);
                if (action.queueId) rawDispatch({ type: "consumePendingQueued", threadId, queueId: action.queueId });
                rawDispatch({ type: "messageAdded", threadId, message: accepted });
                rawDispatch({ type: "sendSettled", threadId, sendId });
                action.onAccepted?.();
                return;
              }
              // A queued send stays off the transcript until drain; the same
              // sendId is idempotent, so a re-POST returns its receipt.
              let unreachable = false;
              const receipt =
                error instanceof TypeError && !pending.stop && !cutOff
                  ? await post().catch((again) => {
                      unreachable = cut.signal.aborted || (again instanceof TypeError && (!recovery?.reached || linkDown()));
                      return null;
                    })
                  : null;
              if (receipt) return settle(receipt);
              if (over()) return;
              if (keep && unreachable && !pending.stop && wait()) return;
              if (typeof threadId === "string") {
                rawDispatch({ type: "sendRejected", botId: action.botId, threadId, sendId });
              }
              if (await restoreStopped(false)) return action.onRejected?.(true);
              showError(cut.signal.aborted ? new ConnectionError() : error);
              action.onError?.();
            })
            .finally(() => {
              keptPosts.current.delete(cut);
              unanswered.current.delete(sendId);
              if (keep && !held) endLine(keep.draftId, sendId);
              if (keep) sendEnded(threadId!, sendId, link);
              if (held) retainDraft = true;
              if (postingBotSends.current.get(sendId) !== pending) return;
              postingBotSends.current.delete(sendId);
              if (!retainDraft) takeQueuedDraft(sendId);
            });
          void holdReload(sending);
          break;
        }
        case "editMessage": {
          const bot = stateRef.current.bots.find((candidate) => candidate.id === action.botId);
          // a running reply keeps its words until its stop lands them in the older version
          if (bot && (!bot.busy || action.expectedSelection)) clearStream(bot.threadId, "edited");
          const path = editPath(action.botId, action.messageId);
          const body = JSON.stringify({ text: action.text, pasted: action.pasted, ...(action.expectedSelection ? { expectedSelection: action.expectedSelection } : {}) });
          once(path, () => {
            // Two tabs can hear the same earlier receipt in reverse order. Only the open editors share a turn.
            const id = crypto.randomUUID();
            let waiting = hasLineLocks;
            if (waiting) void claimLine(id, undefined, path).then(() => {
              waiting = false;
              botPatchQueue.resume();
            });
            const behind = earlierLines(action.botId);
            for (const [id, made] of keptChanges()) if (changedRow(made.action) === action.botId && !ownChanges.current.get(id)) behind.push(id);
            return botPatchQueue.inTurn(action.botId, (signal) => api(path, {
              method: "POST", signal, body,
            }), undefined, { id, messageId: action.messageId, behind, waiting: () => waiting || waitsFor(behind) }).then((body) => {
              if (!body.cancelled) takeReturned(action.botId, body);
              return body.cancelled;
            }).finally(() => letLineGo(id));
          }, body).then((cancelled) => {
            if (cancelled) action.onSettled?.(new ConnectionError());
            else action.onSettled?.();
          }).catch((error) => {
            showError(error);
            action.onSettled?.(error);
          });
          break;
        }
        case "switchBranch":
          api(`/api/bots/${action.botId}/active-branch`, {
            method: "POST",
            body: JSON.stringify({ messageId: action.messageId }),
          }).catch(showError);
          break;
        case "decideRequest": {
          const request = `${action.threadId} ${action.requestId}`;
          const turns = decisions.current;
          // the newest press counts until an answer has gone out
          const going = turns.get(request);
          if (going) going.click = action;
          if (action.behavior === "deny") going?.deny?.();
          const respond = (turn: { click: typeof action }): Promise<void> => {
            const { behavior, message, onError } = turn.click;
            return api(`/api/threads/${action.threadId}/respond`, {
              method: "POST",
              body: JSON.stringify({ requestId: action.requestId, behavior, message }),
            }).then(() => void turns.delete(request), (error) => {
              if (turns.get(request) !== turn) return; // clicked again on a new link: that one speaks
              // refused, so none is out yet; after a lost connection one may be
              if (!(error instanceof ConnectionError) && turn.click.behavior !== behavior) return respond(turn);
              turns.delete(request);
              showError(error);
              onError?.(error instanceof Error ? error.message : String(error));
            });
          };
          const decide = (saved?: Promise<void>) => void once(request, () => {
            const turn: Decision = { click: action };
            turns.set(request, turn);
            if (saved) saved = Promise.race([saved, new Promise<void>((deny) => { turn.deny = deny; })]);
            return saved ? saved.then(() => turns.get(request) === turn ? respond(turn) : undefined) : respond(turn);
          });
          if (action.alwaysAllow) {
            const bot = stateRef.current.bots.find((b) => b.id === action.alwaysAllow!.botId);
            const next = [...new Set([...(bot?.alwaysAllow ?? []), action.alwaysAllow.key])];
            // save the grant BEFORE releasing the bot: it may ask again
            // within milliseconds, and a grant that hasn't landed yet
            // would make "always allow" ask a second time. A failed save
            // still lets this one through — losing a preference must not
            // strand the turn — but it says so.
            const saved = once(`${request} always`, () => api(`/api/bots/${action.alwaysAllow!.botId}`, {
              method: "PATCH",
              body: JSON.stringify({ alwaysAllow: next }),
            })).catch(showError);
            decide(saved);
            break;
          }
          decide();
          break;
        }
        case "answerCard": {
          const bot = stateRef.current.bots.find((b) => b.id === action.botId)!;
          const { threadId } = bot;
          const loaded = bot.messages.find((m) => m.id === action.messageId);
          const asked = loaded ?? action.view?.messages.find((m) => m.id === action.messageId);
          if (!asked?.card) break;
          const card = asked.card;
          const { botId, messageId, answer: choice } = action;
          const reopen = (answer = choice) => {
            cardAnswerGate.current.release(threadId, messageId);
            rawDispatch({ type: "reopenCard", botId, threadId, messageId, answer });
          };
          if (card.requestId) {
            const behavior =
              action.answer === "Allow" ? "allow" : action.answer === "Deny" ? "deny" : "answer";
            api(`/api/bots/${action.botId}/respond`, {
              method: "POST",
              body: JSON.stringify({
                requestId: card.requestId,
                behavior,
                message: behavior === "answer" ? action.answer : undefined,
              }),
            }).catch((error) => {
              reopen();
              showError(error);
            });
          } else {
            const source = loaded ? bot.messages : action.view!.messages;
            const text = card.askUser ? answerText(source, asked, choice) : choice;
            const { actedAt, sendSeq, sentAfterId } = stampSend(stateRef.current, { type: "send", botId, threadId, text }, sendStamps.current, shownRef.current);
            const sendId = crypto.randomUUID();
            const body = JSON.stringify({ text, threadId, cardId: card.askUser ? messageId : undefined, answered: card.askUser ? choice : undefined, sendId, actedAt, sendSeq, sentAfterId });
            if (card.askUser) {
              void holdReload(fetchResponse(`/api/bots/${action.botId}/messages`, { method: "POST", body })
                .then(async (res) => {
                  const receipt = await responseBody(res);
                  // only a 409 carrying the settled question or its linked answer means it settled elsewhere; other refusals lost the answer
                  const settled = res.status === 409 && applySettlement(threadId, action.messageId, receipt?.message, receipt?.answer);
                  if (receipt?.queueId && (settled || receipt.queued)) {
                    const answer = receipt.message?.card?.answered;
                    cardAnswerGate.current.queued(threadId, messageId, receipt.queueId, () => reopen(answer));
                  } else if (settled === "answer") {
                    // Without a card patch the optimistic choice would mask the linked answer.
                    reopen();
                  } else if (settled) {
                    // A peer's queued choice has no local cancellation event. The next snapshot owns the card.
                    cardAnswerGate.current.release(threadId, messageId);
                  }
                  if (settled) return;
                  if (!res.ok) throw new Error(receipt?.error ?? `${res.status} ${res.statusText}`);
                  if (receipt?.cancelled) reopen();
                  else cardAnswerGate.current.accepted(threadId, messageId, sendId, receipt?.message?.id);
                })
                .catch((error) => {
                  reopen();
                  showError(error);
                }));
            } else {
              void holdReload(persistCard(action.botId, action.messageId, { answered: action.answer, dismissed: true })
                .then((open) => open && api(`/api/bots/${action.botId}/messages`, { method: "POST", body }).catch((error) => {
                  cardAnswerGate.current.release(threadId, action.messageId);
                  showError(error);
                })));
            }
          }
          break;
        }
        case "dismissCard": {
          const bot = stateRef.current.bots.find((b) => b.id === action.botId);
          const card = bot?.messages.find((m) => m.id === action.messageId)?.card;
          if (card?.requestId) {
            api(`/api/bots/${action.botId}/respond`, {
              method: "POST",
              body: JSON.stringify({ requestId: card.requestId, behavior: "deny", message: "Dismissed by user." }),
            }).catch(() => {});
          } else {
            persistCard(action.botId, action.messageId, { dismissed: true });
          }
          break;
        }
        case "answerGroupCard": {
          const room = stateRef.current.groups.find((group) => group.id === action.groupId);
          const messages = action.view?.messages ?? room?.messages;
          const asked = messages?.find((message) => message.id === action.messageId);
          if (!room || !asked) break;
          wrapped({
            type: "sendGroup", groupId: room.id, threadId: room.threadId,
            text: answerText(messages!, asked, action.answer), cardId: asked.id, answered: action.answer,
          });
          break;
        }
        case "dismissGroupCard":
          persistGroupCard(action.groupId, action.messageId, { dismissed: true });
          break;
        case "duplicateBot": {
          const source = stateRef.current.bots.find((b) => b.id === action.botId);
          if (!source) break;
          const asked = ++selection.current;
          const duplicateProfile = botCopy(source);
          // the create checks the copy's name and Instructions, so a source the server refuses leaves no blank bot behind
          api("/api/bots", { method: "POST", body: JSON.stringify({ name: duplicateProfile.name, title: duplicateProfile.title, description: duplicateProfile.description }) })
            .then(({ bot }) =>
              api(`/api/bots/${bot.id}`, {
                method: "PATCH",
                // JSON.stringify omits undefined optional fields while preserving
                // an explicit null avatar clear, so duplication mirrors the source.
                body: JSON.stringify(duplicateProfile),
              }).then(({ bot: patched }) =>
                rawDispatch({ type: "botAdded", bot: { ...bot, ...patched, messages: bot.messages }, activate: selection.current === asked }),
              ),
            )
            .catch(showError);
          break;
        }
        case "restoreBot": {
          const gone = deletedOpen.current;
          const asked = gone?.id === action.botId && gone.at === selection.current ? ++selection.current : undefined;
          api(`/api/bot-trash/${action.botId}/restore`, { method: "POST" })
            .then(({ bot }) => {
              rawDispatch({ type: "botPatched", bot });
              if (selection.current === asked || !stateRef.current.selectedId) dispatch({ type: "select", id: action.botId });
              action.onRestored();
            })
            .catch(action.onError);
          break;
        }
        case "deleteGroup":
        case "deleteBot": {
          const removal = action.type === "deleteBot" ? action : { type: "groupDeleted" as const, groupId: action.groupId };
          const url = action.type === "deleteBot" ? `/api/bots/${action.botId}` : `/api/groups/${action.groupId}`;
          setDeleting(rows => [...rows, removal]);
          api(url, { method: "DELETE" }).then(() => {
            rawDispatch(removal);
            if (action.type === "deleteBot") {
              botPatchQueue.cancel(action.botId);
              forgetMemory(action.botId);
              action.onDeleted?.();
            } else groupPatchQueue.cancel(action.groupId);
          }, errorBanner.show).finally(() => setDeleting(rows => rows.filter(row => row !== removal)));
          break;
        }
        case "reorderBots": {
          // Only the newest reorder reacts to a failure, and it takes the server's order: the PUT may have saved.
          const generation = ++reorderGeneration.current;
          const takeServerOrder = () =>
            api("/api/bots?messages=0").then(({ bots }: { bots: Bot[] }) => {
              if (generation !== reorderGeneration.current) return;
              rawDispatch({ type: "reorderBots", botIds: bots.map((bot) => bot.id) });
            });
          api("/api/bots/order", { method: "PUT", body: JSON.stringify({ botIds: action.botIds }) }).catch((error) => {
            if (generation !== reorderGeneration.current) return;
            showError(error);
            takeServerOrder()
              .catch(() => (generation === reorderGeneration.current ? takeServerOrder() : undefined))
              .catch(() => {});
          });
          break;
        }
        case "reorderGroups": {
          // Only the newest reorder reacts to a failure, and it takes the server's order: the PUT may have saved.
          const generation = ++groupReorderGeneration.current;
          const takeServerOrder = () =>
            api("/api/bots?messages=0").then(({ groups }: { groups: Group[] }) => {
              if (generation !== groupReorderGeneration.current) return;
              rawDispatch({ type: "reorderGroups", groupIds: groups.map((group) => group.id) });
            });
          api("/api/groups/order", { method: "PUT", body: JSON.stringify({ groupIds: action.groupIds }) }).catch((error) => {
            if (generation !== groupReorderGeneration.current) return;
            showError(error);
            takeServerOrder()
              .catch(() => (generation === groupReorderGeneration.current ? takeServerOrder() : undefined))
              .catch(() => {});
          });
          break;
        }
        case "markUnread": {
          const bot = stateRef.current.bots.find((b) => b.id === action.botId);
          if (bot) viewedReplies.current.forget(bot.threadId);
          const patch = markUnreadPatch(bot ? previewMessages(bot) : []);
          api(`/api/bots/${action.botId}`, { method: "PATCH", body: JSON.stringify(patch) }).catch(
            () => {},
          );
          break;
        }
        case "windowActivated": {
          if (!routineChatOnScreen(stateRef.current)) break;
          const selected = stateRef.current.selectedId;
          const shown = stateRef.current.bots.find((b) => b.id === selected);
          const shownGroup = stateRef.current.groups.find((g) => g.id === selected);
          if (shown?.unread && (action.opened || !unreadByHand(shown)) && !unseenWakeChat(stateRef.current.routineRuns, shown)) {
            readChat(shown);
          } else if (shownGroup?.unread) {
            readChat(shownGroup);
          }
          break;
        }
        case "select": {
          if (searchLanding.current?.id !== action.id || action.searchLanding) {
            searchLanding.current?.request.abort();
            searchLanding.current = action.searchLanding ? { id: action.id, ...action.searchLanding } : null;
          }
          closeGroupArchive();
          // a chat picked before hydrate drops a pending notification target
          pendingNotificationSwitch.current = null;
          const bot = stateRef.current.bots.find((b) => b.id === action.id);
          const group = stateRef.current.groups.find((g) => g.id === action.id);
          const wake = bot && unseenWakeChat(stateRef.current.routineRuns, bot);
          const openWake = Boolean(bot && wake?.sourceThreadId && action.openWake);
          const threadId = (openWake && wake?.sourceThreadId) || bot?.threadId || group?.threadId;
          if (threadId) syncChat({ threadId });
          if (bot && wake?.sourceThreadId && openWake) {
            if (wake.sourceThreadId !== bot.threadId) {
              dispatch({ type: "switchTask", botId: action.id, threadId: wake.sourceThreadId, wakeRunId: wake.id });
            }
          } else if (!routineChatOnScreen(stateRef.current)) {
            break;
          } else if (bot?.unread && !wake) {
            readChat(bot);
          } else if (group?.unread) {
            readChat(group);
          }
          break;
        }
        case "createGroup": {
          const asked = ++selection.current;
          api(`/api/groups`, {
            method: "POST",
            body: JSON.stringify({
              memberIds: action.memberIds,
              name: action.name,
              section: action.section,
              ...(action.setup ? { setup: action.setup } : {}),
            }),
          })
            .then(({ group }) => {
              rawDispatch({ type: "groupPatched", group });
              if (selection.current === asked) rawDispatch({ type: "select", id: group.id });
              action.onSuccess?.(group);
            })
            .catch((error) => {
              showError(error);
              action.onError?.();
            });
          break;
        }
        case "sendGroup": {
          const threadId =
            action.threadId ?? stateRef.current.groups.find((group) => group.id === action.groupId)?.threadId;
          const sendId = action.sendId;
          if (!sendId) break;
          const actedAt = action.actedAt ?? sendClock(stateRef.current.groups.find((group) => group.id === action.groupId)?.messages);
          const releaseCard = () => {
            if (threadId && action.cardId) cardAnswerGate.current.release(threadId, action.cardId);
          };
          const keep = typeof threadId === "string" ? action.keep : undefined;
          const cut = new AbortController();
          const link = liveLinks.current;
          let held = false;
          let stored = Boolean(action.resend);
          if (keep) {
            if (!action.resend) {
              stored = keepSend({ ...action, sendId, actedAt, threadId: threadId!, keep });
              if (!stored && keep.onStorageFailure) {
                letLineGo(sendId);
                releaseCard();
                rawDispatch({ type: "sendRejected", threadId: threadId!, sendId });
                keep.onStorageFailure();
                break;
              }
              unanswered.current.set(sendId, { threadId: threadId!, sendSeq: action.sendSeq, draftId: keep.draftId });
            }
          }
          // Rooms hold follow-ups in the composer; this POST never returns queued.
          const post = () => {
            if (keep) keptPosts.current.add(cut);
            const request = api(`/api/groups/${action.groupId}/messages`, {
              method: "POST",
              signal: cut.signal,
              body: JSON.stringify({ text: action.text, responder: action.responder, replyToId: action.pickOf ?? action.replyToId, threadId, sendId, pasted: keep?.pasted ?? action.pasted, attached: keep?.attached, mentionIds: action.mentionIds, mentionAt: action.mentionAt, retryOf: action.retryOf, cardId: action.cardId, questionId: action.questionId, answered: action.pickOf ? action.text.trim() : action.answered, actedAt, waited: action.waited, sendSeq: action.sendSeq, sentAfterId: action.sentAfterId }),
            });
            const joining = action.joiningBotId;
            const room = joining && latest.current.groups.find((group) => group.id === action.groupId);
            if (room && room.threadId === threadId && room.busyBotId && (room.busyBotId === joining || room.replying?.some(({ id }) => id === joining))) {
              groupPatchQueue.release(action.groupId, sendId);
              if (keep && stored) joinsTurn({ ...action, threadId: threadId!, sendId, keep });
            }
            return request;
          };
          const sending = postLine(groupPatchQueue, action.groupId, sendId, post, keep && { ...action, sendId, threadId: threadId!, keep })
            .then((body) => {
              cancelledSendsRef.current.delete(sendId);
              if (body?.withdrawn) {
                releaseCard();
                return rawDispatch({ type: "sendRejected", threadId: threadId!, sendId });
              }
              if (receiptRejectsAcceptedSend(body)) {
                releaseCard();
                if (typeof threadId === "string") {
                  rawDispatch({ type: "sendRejected", threadId, sendId });
                }
                if (body?.message && typeof body.threadId === "string") {
                  rawDispatch({ type: "messageAdded", threadId: body.threadId, message: body.message });
                }
                action.onError?.();
                return;
              }
              const settledThread =
                typeof body?.threadId === "string" ? body.threadId : threadId;
              if (body?.message && typeof body.threadId === "string") {
                receiveSend(body.threadId, body.message);
              }
              if (typeof settledThread === "string") {
                // idle: no turn will start, so settle it like a queued send or Thinking never ends
                rawDispatch({ type: "sendSettled", threadId: settledThread, sendId, queued: body?.idle === true });
              }
              action.onAccepted?.();
            })
            .catch(async (error) => {
              const stopped = cancelledSendsRef.current.delete(sendId);
              if (keep && stored && endedElsewhere(sendId)) {
                releaseCard();
                return rawDispatch({ type: "sendRejected", threadId: threadId!, sendId });
              }
              const unreachable = keep && !stopped && (cut.signal.aborted || error instanceof TypeError);
              const wait = () => (held = holdSend({ ...action, sendId, actedAt, threadId: threadId!, keep: keep! }, true));
              const cutOff = unreachable && (cut.signal.aborted || linkDown());
              if (cutOff && wait()) return;
              const conflict = action.cardId && error?.conflict?.message?.id === action.cardId ? error.conflict : undefined;
              const recovery = threadId && !conflict && !cutOff ? await recoverSend(stateRef.current, threadId, sendId, keep?.attachments ? undefined : action.text) : undefined;
              const accepted = recovery?.accepted;
              if (accepted && typeof threadId === "string") {
                rawDispatch({ type: "messageAdded", threadId, message: accepted });
                rawDispatch({ type: "sendSettled", threadId, sendId });
                action.onAccepted?.();
                return;
              }
              // the PC answered the lookup: it can be reached and does not have this line
              if (unreachable && !cutOff && (cut.signal.aborted || !recovery?.reached || linkDown()) && wait()) return;
              if (typeof threadId === "string") {
                rawDispatch({ type: "sendRejected", threadId, sendId });
                if (action.cardId) {
                  // A missed close can arrive with the refusal or on the existing receipt lookup.
                  const message = conflict?.message ?? recovery?.rows.find(row => row.id === action.cardId);
                  const answer = conflict?.answer ?? recovery?.rows.find(row => row.answersCard === action.cardId);
                  if (applySettlement(threadId, action.cardId, message, answer)) return;
                } else if (action.questionId) applySettlement(threadId, action.questionId, error?.conflict?.message, error?.conflict?.answer);
              }
              releaseCard();
              showError(cut.signal.aborted ? new ConnectionError() : roomFileRefusal(error) ?? error);
              action.onError?.();
            })
            .finally(() => {
              keptPosts.current.delete(cut);
              unanswered.current.delete(sendId);
              if (!keep) return;
              if (!held) endLine(keep.draftId, sendId);
              sendEnded(threadId!, sendId, link);
            });
          void holdReload(sending);
          break;
        }
        case "patchGroup": {
          const previous = stateRef.current.groups.find((group) => group.id === action.groupId) ?? { id: action.groupId };
          const fromList = chat !== action.groupId || "pinned" in action.patch;
          groupPatchQueue.enqueue(action.groupId, { ...action.patch, removeMemberId: action.removeMemberId }, previous, undefined, place, fromList);
          // sent at once; the update reload waits until the last one is saved
          void holdReload(groupPatchQueue.flush(action.groupId));
          break;
        }
        case "toggleReaction": {
          const { threadId, messageId, emoji } = action;
          const key = JSON.stringify([threadId, messageId, emoji]);
          const state = stateRef.current;
          const chat = state.bots.find(bot => bot.threadId === threadId) ?? state.groups.find(group => group.threadId === threadId);
          const row = chat?.messages.find(message => message.id === messageId) ?? state.olderPatches[threadId]?.[messageId] ?? action.message;
          const saved = Boolean(row?.reactions?.some(mark => mark.by === "user" && mark.emoji === emoji));
          const pending = reactions.current.get(key) ?? { threadId, messageId, emoji, on: saved, saved, frame: undefined, tail: Promise.resolve() };
          const on = !pending.on;
          pending.on = on;
          reactions.current.set(key, pending);
          rawDispatch({ ...action, on });
          const tail = pending.tail.then(async () => {
            const frame = pending.frame;
            try {
              await api(`/api/threads/${threadId}/messages/${messageId}/reactions`, {
                method: "POST", body: JSON.stringify({ emoji, by: "user", on }),
              });
              if (pending.frame === frame) pending.saved = on;
            } catch (error) {
              showError(error);
            }
            if (pending.tail !== tail) return;
            reactions.current.delete(key);
            if (pending.frame === frame) rawDispatch({ ...action, on: pending.saved });
          });
          pending.tail = tail;
          break;
        }
        case "setModel": {
          const picks = modelPicks.current.get(action.botId) ?? { taken: botBeforeUpdate && shownModelSelection(botBeforeUpdate) };
          modelPicks.current.set(action.botId, picks);
          picks.waits = { selection: action.selection, place };
          rawDispatch({ type: "updateBot", botId: action.botId, patch: { modelTaken: picks.taken } });
          const saving = botPatchQueue.inTurn(action.botId, (signal) => {
            if (picks.waits?.selection === action.selection) picks.waits = undefined;
            return api(`/api/bots/${action.botId}`, {
              method: "PATCH",
              signal,
              body: JSON.stringify({ modelSelection: action.selection, continueRefusal: action.continueRefusal, ...(action.holdForSwitch ? { holdForSwitch: true } : {}) }),
            });
          }, undefined, place).then(body => {
            if (body.bot) picks.taken = shownModelSelection(body.bot);
            action.onApplied?.(body.bot);
          }).catch(error => {
            if (picks.saving === saving && picks.taken) rawDispatch({ type: "setModel", botId: action.botId, selection: picks.taken });
            if (action.onFailure) action.onFailure();
            else showError(error);
          }).finally(() => {
            place?.ended?.();
            if (picks.saving !== saving) return;
            modelPicks.current.delete(action.botId);
            rawDispatch({ type: "updateBot", botId: action.botId, patch: { modelTaken: undefined } });
          });
          picks.saving = saving;
          break;
        }
        case "interrupt": {
          const stopped = stateRef.current.bots.find((bot) => bot.id === action.botId);
          const sends = stopped ? stateRef.current.acceptedSends[stopped.threadId] ?? [] : [];
          const ids = new Set(sends.filter(({ kind }) => kind === "thinking").map(({ sendId }) => sendId));
          if (!action.switchThreadId) {
            stops.current?.postMessage(action.botId);
            botPatchQueue.dropCorrections(action.botId);
            // A POST from any tab can still be on its way when Stop reaches the PC.
            for (const { sendId } of sends) if (postingBotSends.current.get(sendId)?.posted) ids.add(sendId);
            for (const { send } of unconfirmedSends()) {
              const { botId, unsent, withdrawn } = send.sending;
              if (botId === action.botId && send.threadId === stopped?.threadId && !unsent && !withdrawn) ids.add(send.sendId);
            }
          }
          const cancellations = [...ids].map((sendId) => {
            const deletion = api(`/api/bots/${action.botId}/queue/${sendId}?stop=1`, { method: "DELETE" }).catch(() => null);
            return { sendId, deletion };
          });
          landTyping([stopped?.threadId]);
          const release = () => rawDispatch({ type: "stopReleased", botId: action.botId, until: action.until! });
          window.setTimeout(release, STOP_HOLD_MS);
          const threadId = action.switchThreadId ?? stopped?.threadId;
          const origin = threadId ? originsRef.current[threadId] : undefined;
          const dispatchKey = (origin?.active && origin.dispatchKey) || stopped?.dispatchKey || null;
          const interrupting = api(`/api/bots/${action.botId}/interrupt`, { method: "POST", body: JSON.stringify({ threadId, dispatchKey, requireSettled: !!action.switchThreadId }) })
            .then((body) => {
              const returned = takeReturned(action.botId, body);
              if (body.stopped) for (const { sendId } of cancellations) {
                botPatchQueue.release(action.botId, sendId);
                lineStopped(sendId);
              }
              if (body.stopped === false || (action.switchThreadId && body.stopped !== true)) release();
              action.onStopped?.({ stopped: body.stopped === true, returned });
              return returned;
            })
            .catch((error) => {
              if (action.onFailure) action.onFailure();
              else showError(error);
              release();
              return [];
            })
            .finally(() => action.onSettled?.());
          for (const { sendId, deletion } of cancellations) {
            const pending = postingBotSends.current.get(sendId);
            if (!pending) {
              void deletion.then((body) => {
                if (body?.send) takeReturned(action.botId, { returned: [body.send] });
              });
              continue;
            }
            pending.stop = Promise.all([deletion, interrupting]).then(([deleted, returned]) => {
              const removed = Boolean(deleted?.send);
              const back = returned.some((send) => send.sendId === sendId);
              if (removed || back || deleted?.cancelled) {
                botPatchQueue.release(action.botId, sendId);
                lineStopped(sendId);
              }
              return { removed, returned: back };
            });
            botPatchQueue.drop(action.botId, sendId);
          }
          break;
        }
        case "resumeTask": {
          const { packet } = action;
          const key = `${action.botId}\0${packet.threadId}`;
          const settle = (error: string | null, waits = false) => {
            if (pendingTaskResumes.current.get(key) !== click) return;
            click.waits = waits && !click.cut;
            if (click.waits) return;
            pendingTaskResumes.current.delete(key);
            // the bot is at work, which only the list still loading can show
            if (!error && !waits && !listCurrent.current) rawDispatch({ type: "taskPacket", threadId: packet.threadId, packet: { ...packet, flushReason: "progress" } });
            action.onSettled?.(error);
            if (error && !action.onSettled) showError(error);
          };
          const click: ResumeClick = { packet, settle };
          pendingTaskResumes.current.set(key, click);
          api(`/api/bots/${action.botId}/tasks/${packet.threadId}/resume`, { method: "POST" }).then(
            (result) => settle(null, result?.pending === true),
            (error) => settle(error instanceof Error ? error.message : String(error)),
          );
          break;
        }
        case "dismissTaskRecovery":
          api(`/api/bots/${action.botId}/tasks/${action.threadId}/recovery`, {
            method: "POST",
            body: JSON.stringify({ updatedAt: action.updatedAt, flushReason: action.flushReason }),
          }).catch(showError);
          break;
        // tasks: the server answers with the bot AND the live transcript,
        // because switching changes which conversation is on screen
        case "switchTask": {
          cancelSearchForTaskSwitch(action.botId, action.threadId);
          const reconcile = reconcileTaskCards.current;
          const path = action.wakeRunId
            ? `/api/routine-runs/${action.wakeRunId}/open`
            : `/api/bots/${action.botId}/tasks/${action.threadId}`;
          api(path, { method: "POST" })
            .then((r: any) => {
              if (!r?.bot) return;
              if (reconcile === reconcileTaskCards.current && latest.current.taskSwitches[action.botId]?.generation === action.generation) {
                reconcile?.(r.bot);
              }
              dispatch({ type: "taskSwitched", bot: r.bot, generation: action.generation });
            })
            .catch(showError);
          break;
        }
        case "switchGroupTask": {
          cancelSearchForTaskSwitch(action.groupId, action.threadId);
          const asked = groupTaskTicket();
          const opening = openingGroup.current = { id: action.groupId, threadId: action.threadId };
          api(`/api/groups/${action.groupId}/tasks/${action.threadId}`, { method: "POST" })
            .then((r: any) => r?.group && openingGroup.current === opening && showGroupTask(r.group, dispatch, asked))
            .catch(showError)
            .finally(() => { if (openingGroup.current === opening) openingGroup.current = null; });
          break;
        }
        case "interruptGroup": {
          const group = stateRef.current.groups.find((group) => group.id === action.groupId);
          if (!group) break;
          landTyping([group.threadId]);
          const dispatchKey = group.dispatchKey ?? null;
          // a line sent since is in the chat before the group's own state names it
          const line = dispatchKey === null ? undefined : group.messages.findLast((row) => row.role === "user" && row.kind === "text" && !row.from?.botId);
          const sendId = stateRef.current.acceptedSends[group.threadId]?.findLast(entry => !entry.waiting)?.sendId ?? line?.sendId;
          api(`/api/groups/${action.groupId}/interrupt`, { method: "POST", body: JSON.stringify({ threadId: group.threadId, dispatchKey, sendId }) }).then((body) => {
            if (body.ok && body.stopped !== false) for (const id of stoppingGroup) {
              groupPatchQueue.release(action.groupId, id);
              lineStopped(id);
            }
          }).catch(showError);
          break;
        }
        case "updateBot": {
          if (botBeforeUpdate) {
            const fromList = chat !== action.botId || "hidden" in action.patch || "pinned" in action.patch;
            botPatchQueue.enqueue(action.botId, action.patch, botBeforeUpdate, action.onError, place, fromList);
          }
          break;
        }
        case "holdError":
          errorBanner.hold(action.held);
          break;
        default:
          break;
      }
    };
    return wrapped;
  }, [botPatchQueue, groupPatchQueue, errorBanner]);

  const openPendingNotification = useCallback(() => {
    const pending = pendingNotificationSwitch.current;
    const fresh = latest.current;
    if (!fresh.hydrated || !pending) return;
    pendingNotificationSwitch.current = null;
    const { target, onCurrent } = pending;
    const owner = notificationOwner(fresh, target);
    if (!owner) return;
    if (owner.id !== fresh.selectedId) dispatch({ type: "select", id: owner.id });
    switchToNotificationThread(dispatch, target, fresh);
    onCurrent?.(fresh);
  }, [dispatch]);
  useEffect(openPendingNotification, [openPendingNotification, state.hydrated]);

  // a held room line goes out when its room settles, even with that room closed
  useEffect(() => {
    // a cached snapshot can show a room idle that is still mid-turn
    if (!state.hydrated) return;
    for (const group of state.groups) {
      if (composerIsBusy(Boolean(group.working), state.acceptedSends[group.threadId])) continue;
      const draftId = `group:${group.id}:${group.threadId}`;
      const hold = takeClosedRoomHold(draftId);
      if (!hold) continue;
      const { text, requestText, sendId, threadId, revision, replyToId, mentionIds, mentionAt, questionId, at } = hold;
      dispatch({
        type: "sendGroup",
        groupId: group.id,
        text: requestText,
        responder: hold.responder,
        sendId,
        replyToId,
        threadId,
        mentionIds,
        mentionAt,
        questionId,
        actedAt: at,
        waited: true,
        keep: { draftId, text, pasted: hold.pasted, ...filesOf(hold), onStorageFailure: () => returnSendsToComposer(draftId, threadId, [hold]) },
        onError: () => void recoverFailedComposerSend({ draftId, revision, sendId, text, requestText: hold.requestText, replyToId, threadId, mentionIds, mentionAt, picks: hold.picks, questionId, attachments: hold.attachments, pasted: hold.pasted }),
      });
    }
  }, [dispatch, state.hydrated, state.groups, state.acceptedSends]);

  // Each live link sends what is still unanswered, also what the last page lost before the PC answered,
  // with its own sendId: the server matches a copy that did arrive instead of starting it twice.
  const roomsResent = useRef(false);
  useEffect(() => {
    if (!state.hydrated) return;
    if (!roomsResent.current) {
      roomsResent.current = true;
      for (const { draftId, send } of abandonedSends) if (send.sending.room && !send.sending.waiting) void holdReload(resumeRoomSend(draftId, send));
    }
    // a window that has closed since may have left lines too, and they may be older
    if (hasLineLocks) void takeOver();
    else sendWaitingRef.current();
  }, [abandonedSends, state.hydrated, state.connected, opened]);

  // ── initial load + SSE fold ──────────────────────────────────────────
  // A layout effect: the list and the stream take their connections before any view asks for its own.
  useLayoutEffect(() => {
    let alive = true;
    const prefetchAbort = new AbortController();
    const snapshots = createChatSnapshotLoad(async () => {
      const heldAtAsk = new Set(Object.values(latest.current.pendingQueued).flat().map(({ queueId }) => queueId));
      return { ...await chatList(stateRef.current, prefetchAbort.signal), heldAtAsk };
    }, () => alive, firstList);
    let prefetchStarted = Boolean(firstList);
    let snapshotBoundary: string | undefined;
    let appliedSnapshot: Pick<AppState, "bots" | "groups"> & { cursor?: string } = { bots: [], groups: [] };
    type PeripheralKey = "instances" | "config" | "routines" | "workerStatus";
    type PeripheralPart = {
      key: PeripheralKey;
      request: () => Promise<() => void>;
    };
    type PeripheralRefresh = {
      attempt: number;
      generation: number;
      timer: ReturnType<typeof setTimeout> | null;
      version: number;
    };
    const peripheralRefresh = new Map<PeripheralKey, PeripheralRefresh>();
    const refreshState = (key: PeripheralKey) => {
      let current = peripheralRefresh.get(key);
      if (!current) {
        current = { attempt: 0, generation: 0, timer: null, version: 0 };
        peripheralRefresh.set(key, current);
      }
      return current;
    };
    const peripheralParts: PeripheralPart[] = [
      {
        key: "instances",
        request: async () => {
          const { instances } = await api("/api/instances");
          return () => rawDispatch({ type: "instances", instances });
        },
      },
      {
        key: "config",
        request: async () => {
          const config = await api("/api/config");
          return () => rawDispatch({ type: "configStatus", config });
        },
      },
      {
        key: "routines",
        request: async () => {
          const { routines, runs } = await api("/api/routines");
          return () => rawDispatch({ type: "routinesHydrated", routines: routines ?? [], runs: runs ?? [] });
        },
      },
      {
        key: "workerStatus",
        request: async () => {
          if (![...appliedSnapshot.bots, ...appliedSnapshot.groups].some((chat) => chat.workerStatusLater)) return () => {};
          const { threads } = await api("/api/bots/worker-status");
          return () => rawDispatch({ type: "workerStatus", threads });
        },
      },
    ];
    const partByKey = new Map(peripheralParts.map((part) => [part.key, part]));
    const schedulePeripheralRetry = (part: PeripheralPart, error?: Error) => {
      if (!alive) return;
      const refresh = refreshState(part.key);
      if (refresh.timer) return;
      if (error !== undefined) {
        console.warn(`snapshot: ${part.key} refresh failed; retrying`, error);
      }
      const delay = Math.min(30_000, 1_000 * 2 ** Math.min(refresh.attempt, 5));
      refresh.attempt += 1;
      refresh.timer = setTimeout(() => {
        refresh.timer = null;
        void loadPeripheral(part).catch((nextError) => schedulePeripheralRetry(part, nextError));
      }, delay);
    };
    const loadPeripheral = async (part: PeripheralPart): Promise<void> => {
      const refresh = refreshState(part.key);
      if (refresh.timer) {
        clearTimeout(refresh.timer);
        refresh.timer = null;
      }
      const generation = ++refresh.generation;
      const version = refresh.version;
      try {
        const apply = await part.request();
        if (!alive || refresh.generation !== generation) return;
        // Live patches can overtake a peripheral snapshot.
        if (refresh.version !== version) {
          schedulePeripheralRetry(part);
          return;
        }
        apply();
        refresh.attempt = 0;
      } catch (error) {
        // A newer refresh owns this lane now; its result will decide whether
        // another retry is needed.
        if (!alive || refresh.generation !== generation) return;
        throw normalizeSnapshotFailure(error);
      }
    };
    const bumpPeripheralVersion = (...keys: PeripheralKey[]) => {
      for (const key of keys) refreshState(key).version += 1;
    };
    const loadAll = async (): Promise<boolean> => {
      const chat = async () => {
        const reconcileCards = cardAnswerGate.current.beforeSnapshot();
        const snapshot = await snapshots.load(() => snapshotBoundary);
        if (!alive) return;
        rehydrateRequested = false;
        if (!snapshot) throw new Error("Chat snapshot unavailable");
        appliedSnapshot = openFirst.keep({ ...snapshot, groups: snapshot.groups ?? [] });
        awaitingEcho.current.clear();
        const { selectedId } = latest.current;
        // A list requested before the open chat was created cannot confirm its deletion.
        if (selectedId && !snapshot.idsAtAsk.has(selectedId) && !hasChat(appliedSnapshot, selectedId)) {
          const bot = latest.current.bots.find((row) => row.id === selectedId);
          const group = latest.current.groups.find((row) => row.id === selectedId);
          if (bot) appliedSnapshot.bots = [bot, ...appliedSnapshot.bots];
          if (group) appliedSnapshot.groups = [group, ...appliedSnapshot.groups];
        }
        const { bots, groups } = appliedSnapshot;
        const { queued, heldAtAsk } = snapshot;
        const held = latest.current.pendingQueued;
        // The snapshot covers every queue, but only the bot's current task has a transcript.
        reconcileTaskCards.current = queued ? ({ threadId, messages, hasMore }) => {
          if (messages) reconcileCards({ threadId, messages, hasMore }, queued[threadId] ?? []);
        } : undefined;
        rawDispatch({
          type: "hydrate",
          keepThread: pendingNotificationSwitch.current?.target.threadId,
          live: openFirst.isLive,
          bots: bots.map(withChanges.bot),
          groups: (groups ?? []).map(withChanges.group),
          botsUnreadable: snapshot.botsUnreadable,
          createdSections: snapshot.createdSections,
          queued,
          heldAtAsk,
          sidebarOrder: loadSidebarOrder(),
        });
        const { pendingQueued, consumedQueueIds } = latest.current;
        for (const bot of bots) for (const { threadId } of [bot, ...bot.tasks ?? []]) for (const line of held[threadId] ?? []) {
          const delivered = bot.messages?.some((m) => m.queueId === line.queueId || (line.sendId && m.sendId === line.sendId));
          if (!delivered && !consumedQueueIds[line.queueId] && !pendingQueued[threadId]?.some(({ queueId }) => queueId === line.queueId)) returnLineEdit(botDraftId(bot.id, threadId), threadId, line);
        }
        const workerStatus = partByKey.get("workerStatus")!;
        void loadPeripheral(workerStatus).catch((error) => schedulePeripheralRetry(workerStatus, error));
        retryAvatars();
        // Snapshot has busy, not StreamState.signal. Without SSE replay a
        // dispatched turn would otherwise read Preparing for the whole wait.
        // workingThreadId is the thread startTurn actually claimed.
        for (const bot of bots) {
          reconcileTaskCards.current?.(bot);
          const messages = visibleMessages({
            messages: bot.messages ?? [],
            activeLeafId: bot.activeLeafId,
          });
          const last = messages.at(-1)?.id;
          noteStreamTail(bot.threadId, last);
          const threadId = hydrationTurnThread(bot, groups ?? []);
          sameBotReplyThreads.current.delete(bot.threadId);
          if (threadId) {
            const row = threadId === bot.threadId ? turnOriginRow(messages) : undefined;
            // A call can steer a turn that started with a typed message.
            if (threadId === bot.threadId) {
              for (const row of messages) noteCallSend(threadId, row);
            }
            if (!openFirst.isLive(threadId)) markTurnSignal(threadId, "hydrated", bot, last);
            updateOrigin({ threadId, event: { type: "hydrated", turnKey: last ?? threadId, row, now: Date.now() } });
          } else {
            if (!bot.busy) {
              liveTurns.current = liveTurnIdAfter(liveTurns.current, bot.threadId, { type: "turn.completed" });
              const stream = streamRef.current;
              clearStream(bot.threadId, "completed", Boolean(stream.reveal?.[bot.threadId]?.cached && liveReply(stream, bot.threadId, last)));
            }
            updateOrigin({ threadId: bot.threadId, event: { type: "completed" } });
          }
        }
        for (const group of groups ?? []) {
          noteStreamTail(group.threadId, withoutNotices<Message>(group.messages ?? []).at(-1)?.id);
          const messages = group.messages ?? [];
          for (const { slot } of group.replying ?? []) if (!openFirst.isLive(slot)) markTurnSignal(slot, "hydrated");
          const mainId = mainSpeakerId(group);
          const line = group.mainTurn;
          const origin = line?.at ? { id: line.lineId, at: line.at } : turnOriginRow(messages);
          if (!openFirst.isLive(group.threadId)) startGroupAnew(group);
          updateOrigin({ threadId: group.threadId, event: mainId
            ? { type: "hydrated", turnKey: group.messages?.at(-1)?.id ?? group.threadId, row: origin, now: Date.now() }
            : { type: "completed" } });
        }
      };
      const peripherals = firstChatPeripherals(peripheralParts).map((part) => ({
        key: part.key,
        load: () => loadPeripheral(part),
      }));
      const chatReady = await loadSnapshotBoundary(chat, peripherals, (failed, error) => {
        const part = partByKey.get(failed.key);
        if (part) schedulePeripheralRetry(part, error);
      });
      return alive && chatReady;
    };

    let hydrated = false;
    let hydrationPromise: Promise<boolean> | null = null;
    let rehydrateRequested = false;
    const pendingFrames: any[] = [];
    let snapshotBoundaries = 0;
    let handleFrame: (frame: any) => void;
    const receivedAt = new WeakMap<object, number>();
    const arrivals = new Set<string>();
    const arrive = (frame: any) => {
      const row = frame.message, state = latest.current;
      if (frame.kind !== "message" || row?.role !== "bot" || row.beforeLine || !isReply(row) || !chatFrameAfterSnapshot(frame, snapshotBoundary)) return false;
      const key = `${frame.threadId}\0${row.id}`;
      if (arrivals.has(key)) return false;
      arrivals.add(key);
      const visible = document.visibilityState === "visible";
      // another PC's clock can run ahead: its line would mark what comes next as read
      if (!frame.imported) viewedReplies.current.note(state, frame.threadId, row, visible && document.hasFocus());
      // An imported line is old news, and so is a live copy of it.
      if (!isLiveArrival(frame)) return false;
      const id = arrivalChatForFrame(frame, state.hydrated ? state : { ...state, hydrated: openFirst.isLive(frame.threadId) });
      if (id) noteArrival(id);
      buzzOnReply(frame, state, visible);
      const owner = state.bots.find((b) => b.threadId === frame.threadId);
      if (owner?.speakReplies && currentCall() === null && !sameBotReplyThreads.current.has(frame.threadId) && autoSpeaks(frame)) {
        void speaker.speak(row.text, { botId: owner.id, messageId: row.id, voiceId: owner.voice });
      }
      return true;
    };
    const coverFrame = (frame: any) => {
      reconcileCoveredChatFrame(frame, clearStream, clearReasoning, botPatchQueue.cancel);
      // a card or a teammate's line brings its badge with the chat's own frame
      return arrive(frame) || ((frame.bot ?? frame.group)?.unread === true && chatFrameAfterSnapshot(frame, snapshotBoundary));
    };
    const sendRead = (path: string, threadId: string, patch: { unread?: false; readAt?: number }) => {
      // No api(): a mark without an answer would hold the update reload.
      request(path, { method: "PATCH", body: JSON.stringify(patch) }).catch((error) => {
        if (error instanceof ConnectionError) viewedReplies.current.lost(threadId);
      });
    };
    const acknowledge = (replies: any[]) => {
      const receipt = viewedReplies.current.coveredPatch(latest.current, replies, document.visibilityState === "visible" && document.hasFocus());
      if (receipt?.patch.unread === false) rawDispatch({ type: "windowActivated" });
      if (receipt?.path) sendRead(receipt.path, receipt.threadId, receipt.patch);
    };
    const startGroupAnew = (group: Group) => {
      if (mainSpeakerId(group)) return markTurnSignal(group.threadId, "hydrated");
      liveTurns.current = liveTurnIdAfter(liveTurns.current, group.threadId, { type: "turn.completed" });
      clearStream(group.threadId, "completed");
    };
    const openFirst = createOpenChatFirst({
      chats: () => latest.current,
      waiting: () => alive && !hydrated,
      fetchPage: ({ threadId, messages, pageHead }) => {
        // as far up as the person has read, so the place stays
        const pages = pageHead ? Math.min(5, Math.floor(messages.length / MESSAGE_PAGE) + 1) : 1;
        return api(`/api/threads/${threadId}/messages?limit=${MESSAGE_PAGE}${pages > 1 ? `&pages=${pages}` : ""}`, { signal: prefetchAbort.signal });
      },
      draw: (chat) => {
        const keepThread = pendingNotificationSwitch.current?.target.threadId;
        if ("memberIds" in chat) {
          rawDispatch({ type: "groupPatched", group: withChanges.group(chat), opening: true, keepThread });
          noteStreamTail(chat.threadId, withoutNotices(chat.messages).at(-1)?.id);
          startGroupAnew(chat);
          for (const { slot } of chat.replying ?? []) markTurnSignal(slot, "hydrated");
          return;
        }
        rawDispatch({ type: "botPatched", bot: withChanges.bot({ ...chat, messages: keepNewestScreenFrames(chat.messages) }), opening: true, keepThread });
        const shown = visibleMessages(chat);
        noteStreamTail(chat.threadId, shown.at(-1)?.id);
        sameBotReplyThreads.current.delete(chat.threadId);
        if (hydrationTurnThread(chat, latest.current.groups) !== chat.threadId) return;
        for (const row of shown) noteCallSend(chat.threadId, row);
        markTurnSignal(chat.threadId, "hydrated", chat, shown.at(-1)?.id);
      },
      sent: awaitingEcho.current,
      held: pendingFrames,
      handle: (frame) => runOrReport(() => handleFrame(frame)),
      cover: coverFrame,
      covered: acknowledge,
    });
    const askOpenChat = () => void openFirst.ask([...latest.current.bots, ...latest.current.groups].find((chat) => chat.id === latest.current.selectedId));
    askOpenChatRef.current = askOpenChat;
    const olderList = () => snapshotBoundary && appliedSnapshot.cursor && !snapshotCoversHello(appliedSnapshot.cursor, snapshotBoundary) ? appliedSnapshot.cursor : undefined;
    const hydrate = (cursor?: string): Promise<boolean> => {
      snapshotBoundary = cursor;
      if (hydrationPromise) {
        // The active load validates against this newer boundary before it applies.
        rehydrateRequested = true;
        askOpenChat();
        return hydrationPromise;
      }
      // A list drawn before the hello stays; from one older than the first hello the stream opens again.
      if (hydrated && (snapshotCoversHello(appliedSnapshot.cursor, cursor) || (snapshotBoundaries === 1 && snapshotCoversHello(cursor, appliedSnapshot.cursor)))) return Promise.resolve(true);
      hydrated = false;
      listCurrent.current = false;
      askOpenChat();
      hydrationPromise = (async () => {
        let loaded = false;
        do {
          rehydrateRequested = false;
          loaded = await loadAll();
        } while (alive && rehydrateRequested);
        if (!alive || !loaded) return false;
        hydrated = true;
        listCurrent.current = true;
        const older = olderList();
        const covered: any[] = [];
        for (const frame of pendingFrames.splice(0)) {
          // the stream sends it again once it opens from the older list
          if (older && frame.seq !== undefined) continue;
          if (chatFrameAfterSnapshot(frame, appliedSnapshot.cursor)) runOrReport(() => handleFrame(frame));
          else if (coverFrame(frame)) covered.push(frame);
        }
        acknowledge(covered);
        // Text held behind the snapshot is history now: it lands whole.
        flushDeltas();
        // a Stop the stream lost ended every Resume clicked before it
        const stopped = taskPackets(appliedSnapshot).filter((packet) => packet?.flushReason === "stop");
        for (const { packet, settle } of pendingTaskResumes.current.values()) {
          if (stopped.some((stop) => stop?.threadId === packet.threadId && stop.updatedAt > packet.updatedAt)) settle(null);
        }
        // A chat snapshot can cover save frames, but it does not include memory files.
        noteMemorySnapshot();
        return true;
      })().finally(() => {
        hydrationPromise = null;
      });
      return hydrationPromise;
    };
    // Drawn as it lands; hello only checks it.
    void firstList?.then((list) => { if (alive && list && !hydrated && !hydrationPromise) void hydrate(); });
    // Asks for the list if that one failed and SSE never says hello; well past a cold start's slowest hello.
    const hydrationFallback = setTimeout(() => { if (!hydrated) void hydrate(); }, 10_000);

    // The hydrate decision belongs to the hello frame, not to onopen: the
    // server replays what we missed when it can, and re-downloading every
    // transcript on a reconnect it already covered is pure waste.
    handleFrame = (frame) => {
      const now = receivedAt.get(frame) ?? Date.now();
      const frameThread: string | undefined = frame.threadId ?? frame.event?.threadId ?? frame.bot?.threadId ?? frame.group?.threadId;
      const held = frameThread === undefined ? undefined : settling.current.get(frameThread);
      if (held) {
        held.push(() => handleFrame(frame));
        return;
      }
      // At most STREAM_PACE_MS: the tail types out, then the settled reply takes over.
      if (
        frame.kind === "message" &&
        frame.message?.role === "bot" && frame.message.kind === "text" && frame.message.quick?.state !== "answer" &&
        deltaBuffer.current.get(frame.threadId)?.ramps?.length &&
        document.visibilityState === "visible" &&
        !reducedMotion()
      ) {
        settling.current.set(frame.threadId, [() => handleFrame(frame)]);
        return;
      }
      if (frame.kind === "instances") bumpPeripheralVersion("instances");
      else if (frame.kind === "config") bumpPeripheralVersion("config", "instances");
      else if (frame.kind === "routine" || frame.kind === "routine.deleted" || frame.kind === "routine.run") {
        bumpPeripheralVersion("routines");
      }
      switch (frame.kind) {
        case "picture":
          pictureLanded(frame.name);
          break;
        case "start-card.closed":
          window.dispatchEvent(new CustomEvent("orbit:start-card-closed", { detail: frame.threadId }));
          break;
        case "board":
          window.dispatchEvent(new Event(BOARD_CHANGED_EVENT));
          break;
        case "catching-up":
          window.dispatchEvent(new CustomEvent("orbit:catching-up", { detail: frame.threadId }));
          break;
        case "peer.preview":
          if (frame.saved) rawDispatch({ type: "messageAdded", threadId: frame.threadId, message: frame.saved, imported: true });
          peerPreviews.frame(frame);
          break;
        case "devices":
          window.dispatchEvent(new CustomEvent("orbit-devices-change", { detail: { reset: frame.reset } }));
          break;
        case "room.files":
          roomFileRemoved(frame.roomId);
          break;
        case "activity.changed":
          window.dispatchEvent(new Event("orbit:activity-changed"));
          break;
        case "turn.dispatch":
          if (frame.threadId && !idleSnapshotCoversStart(appliedSnapshot, frame.threadId, frame.seq)) {
            liveTurns.current = liveTurnIdAfterDispatch(liveTurns.current, frame.threadId, frame.createdAt);
            updateOrigin({ threadId: frame.threadId, event: { type: "dispatch", turnKey: liveTurns.current[frame.threadId], dispatchKey: frame.createdAt ?? liveTurns.current[frame.threadId], now: begunAt(frame.createdAt, now) } });
            clearStream(frame.threadId, "dispatched");
          }
          break;
        case "message": {
          if (frame.message) {
            const imported = frame.imported && frame.message.remoteWorker === undefined && (frame.message.kind === "launch" || frame.message.workerSessionId);
            appendStreamRow(frame.threadId, imported ? { ...frame.message, remoteWorker: true } : frame.message, frame.workerPermissions, frame.imported);
            updateOrigin({ threadId: frame.threadId, event: { type: "row", row: frame.message, now } });
          }
          arrive(frame);
          const line = frame.message?.role === "user" && (frame.message.queueId ??
            stateRef.current.pendingQueued[frame.threadId]?.find((entry) => entry.sendId && entry.sendId === frame.message.sendId)?.queueId);
          if (typeof line === "string") rawDispatch({ type: "consumePendingQueued", threadId: frame.threadId, queueId: line });
          // a settled assistant bubble replaces the in-flight stream
          const reset = frame.message && streamResetFor(frame.message);
          const streamThread = frame.message?.roomReplyId ? `room-reply-${frame.message.roomReplyId}` : frame.threadId;
          if (reset === "reasoning") clearReasoning(streamThread);
          if (reset === "stream") clearStream(streamThread);
          break;
        }
        case "message.patch": {
          for (const pending of reactions.current.values()) {
            if (pending.threadId !== frame.threadId || pending.messageId !== frame.message.id) continue;
            pending.frame = frame.message;
            pending.saved = Boolean(pending.frame!.reactions?.some(mark => mark.by === "user" && mark.emoji === pending.emoji));
            pending.on = pending.saved;
          }
          // read before the patch lands: the glow needs the card's old status
          const arrivalId = arrivalChatForRoutinePatch(frame, stateRef.current);
          rawDispatch({ type: "messagePatched", threadId: frame.threadId, message: frame.message, moved: frame.moved });
          if (arrivalId) noteArrival(arrivalId);
          break;
        }
        case "thread":
          rawDispatch({ type: "threadActive", threadId: frame.threadId, activeLeafId: frame.activeLeafId, workerPermissions: frame.workerPermissions });
          // a rewind also invalidates any half-streamed text from the old branch
          clearStream(frame.threadId, "rewound");
          peerPreviews.thread(frame.threadId, frame.activeLeafId ?? null);
          if (frame.activeLeafId) noteStreamTail(frame.threadId, visibleMessages({ messages: stateRef.current.bots.find((bot) => bot.threadId === frame.threadId)?.messages ?? [], activeLeafId: frame.activeLeafId, hasMore: true }).at(-1)?.id ?? frame.activeLeafId);
          break;
        case "task.packet":
          rawDispatch({ type: "taskPacket", threadId: frame.threadId, packet: frame.packet });
          break;
        case "task.resume":
          pendingTaskResumes.current.get(`${frame.botId}\0${frame.threadId}`)?.settle(frame.error ?? null);
          break;
        case "bot": {
          const bot = frame.bot as BotAnnouncement;
          reconcileTaskCards.current?.(bot);
          // reading the selected chat clears its badge immediately - but only
          // on the window actually being looked at right now
          const readPatch = viewedReplies.current.patch(bot, shouldClearSelectedUnread(stateRef.current, bot, document.visibilityState === "visible" && document.hasFocus()));
          if (readPatch) sendRead(`/api/bots/${bot.id}`, bot.threadId, readPatch);
          rawDispatch({
            type: "botPatched",
            bot: withChanges.bot(bot),
            history: frame.history,
          });
          break;
        }
        case "group": {
          const group = frame.group as Partial<Group> & { id: string };
          // reading the selected room clears its badge immediately - but only
          // on the window actually being looked at right now
          const readPatch = viewedReplies.current.patch(group, shouldClearSelectedUnread(stateRef.current, group, document.visibilityState === "visible" && document.hasFocus()));
          if (readPatch) sendRead(`/api/groups/${group.id}`, group.threadId!, readPatch);
          // every group frame is a full snapshot, so a missing pinnedCwd means not pinned, and missing visitors a guest link that ended
          rawDispatch({ type: "groupPatched", group: withChanges.group({ pinnedCwd: undefined, visitors: undefined, ...group }) });
          break;
        }
        // the harness decided this was worth interrupting for; the toggle
        // in each bot's settings is what gates it, server-side
        case "notify": {
          // only things that just happened toast. A resumed stream replays
          // buffered frames, and a replay from before frames carried a time
          // has no age to check, so it stays quiet. This gates the toast
          // only; everything else the frame drives is untouched.
          const stale = () => frame.at === undefined
            ? frame.replayed === true
            : serverTime() - frame.at > NOTIFY_TOAST_MS;
          // the wrapped dispatch, not rawDispatch: `select` clears the badge
          // in local state either way, but only the wrapper PATCHes
          // unread:false back. Opening a bot from its own notification and
          // watching the badge return on the next hydration is exactly the
          // bug that makes notifications feel broken.
          if (!stale()) {
            const { threadId, botId, cardId, replyAt } = frame.notification;
            const owner = notificationOwner(latest.current, frame.notification)?.id;
            const stillCurrent = () => {
              const state = latest.current;
              const bot = state.bots.find(b => b.id === botId);
              const chat = notificationGroup(state, frame.notification) ?? bot;
              if (stale() || bot?.notifications === false || (owner && chat?.id !== owner)) return false;
              if (alertWasRead(chat, threadId, frame.at, replyAt, serverTime)) return false;
              return !cardId || questionWaiting(state, threadId, cardId);
            };
            queueAlert(() => {
              if (!stillCurrent()) return;
              showNotification(
                frame.notification,
                (target) => openNotificationTarget(dispatch, target, latest.current, false, stateSource.uncoveredThread.current),
                visibleNotificationThread(latest.current),
                notificationGroup(latest.current, frame.notification)?.id,
                stillCurrent,
              );
            });
          }
          break;
        }
        case "group.deleted":
          if (openFirst.restored(frame.groupId, frame.seq)) break;
          rawDispatch({ type: "groupDeleted", groupId: frame.groupId });
          break;
        case "routine":
          rawDispatch({ type: "routinePatched", routine: frame.routine });
          break;
        case "routine.deleted":
          rawDispatch({ type: "routineDeleted", routineId: frame.routineId });
          break;
        case "routine.run":
          rawDispatch({ type: "routineRunPatched", run: frame.run });
          break;
        case "runtime": {
          const event = frame.event;
          const current = isCurrentTurnEvent(liveTurns.current, event.threadId, event.turnId);
          if (event.type !== "content.delta" && current) setStream((prev) => heardEngine(prev, event.threadId));
          if (event.type === "content.delta") {
            if (!current) break;
            // Batch token deltas per animation frame (t3code-style): a fast
            // stream dispatches once per frame instead of once per token, so
            // the app tree re-renders at most ~60x/s while streaming.
            const buf = deltaBuffer.current;
            if (event.streamKind === "assistant_text" || event.streamKind === "reasoning_text") {
              if (event.streamKind === "assistant_text" && event.itemId) {
                const previous = replyItems.current.get(event.threadId);
                if (previous && previous !== event.itemId) clearStream(event.threadId);
                replyItems.current.set(event.threadId, event.itemId);
              }
              const tail = lastMessageIdFor(event.threadId);
              const pending = buf.get(event.threadId);
              const base: PendingDeltas = pending?.tail === tail ? pending : { tail };
              const next: PendingDeltas = { ...applyStreamDelta(base, event.streamKind, event.delta), tail };
              // Only a live turn's reply types out; text after the turn ended lands whole.
              if (event.streamKind === "assistant_text") {
                trackReplyText(event.threadId);
                next.replyTurnId = event.turnId;
                next.ramps = loadReplyStyle() === "live" && event.threadId in liveTurns.current
                  ? rampStream(base.ramps ?? [], event.delta.length, next.streaming?.length ?? 0, streamRef.current.streaming[event.threadId]?.length ?? 0, performance.now())
                  : undefined;
              }
              buf.set(event.threadId, next);
              scheduleDeltaFlush();
            }
          } else if (event.type === "turn.completed") {
            if (!isCurrentTurnCompletion(liveTurns.current, event.threadId, event.turnId)) break;
            liveTurns.current = liveTurnIdAfter(liveTurns.current, event.threadId, event);
            updateOrigin({ threadId: event.threadId, event: { type: "completed" } });
            // flush any buffered tail before clearing so no tokens are lost
            flushDeltas();
            clearStream(event.threadId, "completed", event.stopReason === "cancelled" || (event.ok !== false && loadReplyStyle() === "paragraphs"));
            sameBotReplyThreads.current.delete(event.threadId);
            turnCompleted(event.threadId);
          } else if (event.type === "turn.started" || event.type === "turn.retrying") {
            if (idleSnapshotCoversStart(appliedSnapshot, event.threadId, frame.seq)) break;
            if (!isReplacementTurnStart(liveTurns.current, event.threadId, event.turnId, event.createdAt)) break;
            liveTurns.current = liveTurnIdAfter(liveTurns.current, event.threadId, event);
            const owner = stateRef.current.bots.find((bot) => bot.threadId === event.threadId);
            const messages = owner ? visibleMessages(owner) : stateRef.current.groups.find((group) => group.threadId === event.threadId)?.messages ?? [];
            updateOrigin({ threadId: event.threadId, event: { type: "started", turnKey: liveTurns.current[event.threadId] ?? event.threadId, row: turnOriginRow(messages), retry: event.type === "turn.retrying", at: event.createdAt && begunAt(event.createdAt, now), now } });
            markTurnSignal(event.threadId, event.type === "turn.started" ? "started" : "retrying");
          } else if (
            event.type === "account.rate-limits.updated" &&
            typeof event.providerInstanceId === "string" &&
            Array.isArray(event.windows)
          ) {
            rawDispatch({
              type: "rateLimits",
              instanceId: event.providerInstanceId,
              report: { windows: event.windows, observedAt: event.observedAt ?? event.createdAt },
            });
          }
          break;
        }
        case "screen":
          rawDispatch({ type: "screenFrame", botId: frame.botId, png: frame.png, mime: frame.mime ?? "image/png" });
          break;
        case "computer":
          rawDispatch({ type: "provisioning", botId: frame.botId, on: frame.state === "provisioning" });
          break;
        case "group.send.idle":
          rawDispatch({ type: "sendSettled", threadId: frame.threadId, sendId: frame.sendId, queued: true });
          break;
        case "voice.answer":
          voiceAnswered(frame);
          break;
        case "voice.outcome":
          voiceSettled(frame);
          break;
        case "voice.taken":
          callTaken(frame.callId);
          break;
        case "queue.waiting":
          rawDispatch({ type: "queueWaiting", threadId: frame.threadId, queued: frame.queued ?? [] });
          break;
        case "queue.cancelled":
          for (const send of frame.sends ?? []) {
            cardAnswerGate.current.cancel(send);
            rawDispatch({ type: "cancelQueued", botId: frame.botId, threadId: send.threadId, queueId: send.queueId });
            returnLineEdit(botDraftId(frame.botId, send.threadId), send.threadId, send);
            if (send.sendId) dispatch({ type: "cancelWaiting", threadId: send.threadId, sendId: send.sendId, heard: true });
          }
          queueCancelled((frame.sends ?? []).flatMap((send: { sendId?: string }) => send.sendId ? [send.sendId] : []));
          break;
        case "bot.emptied":
          forgetBotDrafts(frame);
          for (const [sendId, back] of withdrawals.current) if (back.botId === frame.botId) withdrawals.current.delete(sendId);
          for (const { action } of [...waitingSends.current.values(), ...postingBotSends.current.values()]) {
            if (action?.type === "send" && action.botId === frame.botId) {
              dispatch({ type: "cancelWaiting", threadId: action.threadId, sendId: action.sendId, heard: true });
            }
          }
          break;
        case "bot.deleted":
          if (openFirst.restored(frame.botId, frame.seq)) break;
          botPatchQueue.cancel(frame.botId);
          forgetMemory(frame.botId);
          rawDispatch({ type: "deleteBot", botId: frame.botId });
          break;
        case "bots.sections":
          rawDispatch({ type: "createdSections", names: frame.createdSections });
          break;
        case "bots.order":
          // A saved order is the truth: a failure handler or refetch still in flight is now stale.
          reorderGeneration.current += 1;
          rawDispatch({ type: "reorderBots", botIds: frame.botIds });
          break;
        case "groups.order":
          // A saved order is the truth: a failure handler or refetch still in flight is now stale.
          groupReorderGeneration.current += 1;
          rawDispatch({ type: "reorderGroups", groupIds: frame.groupIds });
          break;
        case "instances":
          instancesVersion.current += 1;
          rawDispatch({ type: "instances", instances: frame.instances, preserveRateLimits: true });
          break;
        case "usage.board":
          usageBoardFrame(frame.revision);
          break;
        // a key changed and the fleet hot-reloaded — refresh the picker so
        // newly available providers un-dim immediately
        case "config":
          rawDispatch({
            type: "configStatus",
            config: configStatusFromFrame(frame),
          });
          {
            const instances = partByKey.get("instances");
            if (instances) {
              void loadPeripheral(instances).catch((error) =>
                schedulePeripheralRetry(instances, error),
              );
            }
          }
          break;
      }
    };
    trackStream(undefined);
    let oldSaves: AbortController[] = [];
    const yieldLines = () => {
      pauseLines(true);
      botPatchQueue.dropCorrections();
    };
    document.addEventListener("freeze", yieldLines);
    const stopLive = openLiveEvents({
      batchReplayFrom: frame => isChatFrame(frame) || frame.kind === "runtime" || frame.kind === "notify" || frame.kind === "peer.preview",
      onCurrent: (current) => {
        if (!current) notePageIn(false);
        else if (!streamCurrent.current && alive) setPagesIn((count) => count + 1);
        streamCurrent.current = current;
        if (alive) setCatchingUp(!current);
        if (current) openPendingNotification();
      },
      wakeQuietMs: window.ogb ? 0 : LIVE_EVENTS_WAKE_QUIET_MS,
      onServerTime: noteServerTime,
      onOpen: (lost) => {
        pauseLines(false);
        sessionLive();
        trackStream(true);
        rawDispatch({ type: "connected", value: true });
        if (lost) {
          liveLinks.current++;
          cutKeptPosts();
          for (const save of oldSaves) save.abort(new ConnectionError());
        }
        setOpened((count) => count + 1);
        uploadsOnline(lost);
        pictureLanded();
        askJoinedAgain(lost);
        usageBoardReconnected();
        if (!prefetchStarted && !hydrated && !hydrationPromise) snapshots.prefetch();
        prefetchStarted = true;
      },
      onLost: yieldLines,
      onMoved: () => {
        askReadsAgain("/api/bots?messages=");
        askReadsAgain("/api/threads/");
      },
      onSilent: () => {
        askReadsAgain();
        releaseEdits();
        // may never answer; one sent from here on goes over the new link
        oldSaves = [...botPatchQueue.requests(), ...groupPatchQueue.requests()];
      },
      onError: () => {
        trackStream(false);
        rawDispatch({ type: "connected", value: false });
        uploadsOffline();
        cutKeptPosts();
        const tailnet = location.hostname.endsWith(".ts.net");
        if (relaySignInSite() || tailnet) void sessionState().then((state) => {
          if (state === "gone") return leaveSignedOut();
          if (state === "refused" && tailnet) rawDispatch({ type: "signedOut" });
        });
      },
      onSnapshotRequired: (cursor) => {
        clearTimeout(hydrationFallback);
        // Frames buffered before this non-resumable stream belong to an
        // abandoned generation. Keep the new generation behind hydrate().
        pendingFrames.splice(0);
        arrivals.clear();
        deltaBuffer.current.clear();
        for (const threadId of replyItems.current.keys()) {
          if (!streamRef.current.reveal?.[threadId]?.cached) replyItems.current.delete(threadId);
        }
        liveTurns.current = {};
        // A list drawn on this opening is seconds old: its open chat needs no page of its own.
        openFirst.reset(hydrated && !snapshotBoundaries ? undefined : cursor);
        for (const click of pendingTaskResumes.current.values()) {
          click.cut = true;
          if (click.waits) click.settle(null, true);
        }
        settling.current.clear();
        peerPreviews.reset();
        noteJoinedFrame(null);
        // The mount's deferred load covers the first boundary; a later one may follow a missed instances frame.
        const instances = partByKey.get("instances");
        if (snapshotBoundaries++ > 0 && instances) {
          void loadPeripheral(instances).catch((error) => schedulePeripheralRetry(instances, error));
        }
        return hydrate(cursor).then((ready) => ready && (olderList() ?? true));
      },
      onFrame: (frame) => {
        receivedAt.set(frame, Date.now());
        if (frame.kind === "joined") {
          const roomId = (frame as { roomId?: unknown }).roomId;
          noteJoinedFrame(typeof roomId === "string" ? roomId : null);
        }
        // Heard at once: an Off must not wait for the chats to load.
        if (frame.kind === "stats.switch") {
          statsSwitchMoved("capture" in frame && frame.capture === true);
          return;
        }
        // the end of a Resume too: a list can hang
        if (openFirst.repeats(frame)) return;
        if (!hydrated && frame.kind !== "task.resume" && !openFirst.takes(frame)) {
          pendingFrames.push(frame);
          return;
        }
        noteMemoryFrame(frame, stateRef.current);
        handleFrame(frame);
        // A resume replays what this window missed: it lands whole.
        if (frame.replayed) flushDeltas();
      },
    });
    reconnectLiveRef.current = stopLive.reconnect;
    loseLiveRef.current = stopLive.lost;
    const stopUploads = watchUploadLink(stopLive.lost);
    // rAF never fires while hidden, so text streamed meanwhile would miss the
    // restored window's first frame, and a reply waiting on its tail would never settle.
    const flushOnVisibility = () => {
      flushDeltas();
      if (document.visibilityState === "visible") pictureLanded();
    };
    document.addEventListener("visibilitychange", flushOnVisibility);
    const instancesPart = partByKey.get("instances");
    const stopDeferredInstances = instancesPart
      ? scheduleDeferredInstancesLoad(() => {
          if (!alive) return;
          void loadPeripheral(instancesPart).catch((error) =>
            schedulePeripheralRetry(instancesPart, error),
          );
        })
      : () => {};
    return () => {
      alive = false;
      prefetchAbort.abort();
      document.removeEventListener("visibilitychange", flushOnVisibility);
      stopDeferredInstances();
      clearTimeout(hydrationFallback);
      for (const refresh of peripheralRefresh.values()) {
        if (refresh.timer) clearTimeout(refresh.timer);
      }
      reconnectLiveRef.current = null;
      loseLiveRef.current = null;
      askOpenChatRef.current = null;
      document.removeEventListener("freeze", yieldLines);
      stopUploads();
      stopLive();
    };
  }, []);

  // Opened while the list is on its way: it comes ahead of the others too.
  const openThread = [...confirmed.bots, ...confirmed.groups].find((chat) => chat.id === confirmed.selectedId)?.threadId;
  useEffect(() => askOpenChatRef.current?.(), [openThread]);

  // Re-probe the engines on demand. A CLI installed while the app is running
  // is invisible until something asks again — the setup screens expose this
  // as "Check again" so the user isn't told to restart when a refresh will do.
  const loadInstances = useCallback(async (query: "" | "?refresh=failed" | "?refresh=1" | "?rescan=1"): Promise<EngineCheck> => {
    const reads = instanceReads.current;
    const read = ++reads.asked;
    const version = instancesVersion.current;
    try {
      const { instances = [] } = await api(`/api/instances${query}`);
      if (version !== instancesVersion.current) {
        // The rows that overtook this check may lack what it found; the server's last check has both.
        if (query) void loadInstances("");
        return stateRef.current.instances;
      }
      // A plain read answers from the last check, so it never replaces a check that landed after it was asked for.
      if (!query && read <= reads.landed) return stateRef.current.instances;
      reads.landed = query ? reads.asked : read;
      rawDispatch({ type: "instances", instances, preserveRateLimits: true });
      return instances;
    } catch (error) {
      // offline or server down: the existing list stays
      return error instanceof ServerError && error.status === 401 ? "signedOut" : "failed";
    }
  }, []);
  // One engine check at a time: the one in flight may have begun before an install finished,
  // so any asked for meanwhile share a single check right after it.
  const engineChecks = useRef<{ running?: Promise<EngineCheck>; next?: Promise<EngineCheck>; rescan: boolean }>({ rescan: false });
  const refreshInstances = useCallback((mode: boolean | "passive" | "failed" = false) => {
    if (!mode) return loadInstances("");
    const checks = engineChecks.current;
    if (mode === "failed") return checks.running ?? loadInstances("?refresh=failed");
    const run = () => {
      const query = checks.rescan ? "?rescan=1" : "?refresh=1";
      checks.next = undefined;
      checks.rescan = false;
      return checks.running = loadInstances(query).finally(() => { checks.running = undefined; });
    };
    checks.rescan ||= mode === true;
    return checks.next ?? (checks.running ? checks.next = checks.running.then(run) : run());
  }, [loadInstances]);

  // The Windows install window reports its finish itself. Heard once here: each screen asking for itself
  // put a second full check in front of the row on top.
  useEffect(() => window.ogb?.onEngineInstallDone?.(() => { void refreshInstances("passive"); }), [refreshInstances]);

  // Installing a CLI or signing one in happens in a terminal, outside this
  // window — so the moment the user comes back is exactly when our engine
  // snapshot is most likely stale. Re-probe on focus, but only after a real
  // trip away: a probe can itself flash a window that steals focus, so a blur
  // during or just after one must not count, or the return probes again.
  const focusProbe = useRef({ blurredAt: 0, quietUntil: 0 });
  useEffect(() => {
    const AWAY_MS = 5000;
    const onBlur = () => {
      const now = Date.now();
      focusProbe.current.blurredAt = now < focusProbe.current.quietUntil ? 0 : now;
    };
    const onFocus = () => {
      const { blurredAt } = focusProbe.current;
      focusProbe.current.blurredAt = 0;
      if (!blurredAt || Date.now() - blurredAt < AWAY_MS) return;
      focusProbe.current.quietUntil = Infinity;
      void refreshInstances("passive").finally(() => {
        focusProbe.current.quietUntil = Date.now() + AWAY_MS;
      });
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, [refreshInstances]);

  // A chat left open on a hidden or unfocused window is not "read" until the
  // window is actually visible and focused again - that moment is the only
  // honest signal, so both events feed the same check.
  const looked = useRef(false);
  const { hydrated } = state;
  useEffect(() => {
    const onWindowActivated = (event?: Event) => {
      if (document.visibilityState === "visible" && document.hasFocus()) {
        // the first look at a loaded page opens the chat in front, so it reads a mark made before
        const opened = hydrated && !looked.current;
        looked.current ||= opened;
        const { bots, selectedId } = stateRef.current;
        if (event || (opened && bots.some((bot) => bot.id === selectedId && bot.unread && unreadByHand(bot)))) dispatch({ type: "windowActivated", opened });
      }
    };
    onWindowActivated();
    window.addEventListener("focus", onWindowActivated);
    document.addEventListener("visibilitychange", onWindowActivated);
    return () => {
      window.removeEventListener("focus", onWindowActivated);
      document.removeEventListener("visibilitychange", onWindowActivated);
    };
  }, [dispatch, hydrated]);

  // Opening a chat settles its fired routines, once that conversation is on screen.
  const chatOnScreen = routineChatOnScreen(state);
  const coveredAt = useRef<number | null>(null);
  useLayoutEffect(() => {
    const before = coveredAt.current;
    coveredAt.current = chatOnScreen ? null : selection.current;
    if (chatOnScreen && before !== null && document.visibilityState === "visible" && document.hasFocus()) {
      dispatch({ type: "windowActivated", opened: before !== selection.current });
    }
  }, [chatOnScreen, dispatch]);
  const shownBot = chatOnScreen ? state.bots.find((b) => b.id === state.selectedId) : undefined;
  const shownChat = shownBot ?? (chatOnScreen ? state.groups.find((g) => g.id === state.selectedId) : undefined);
  const shownWake = shownBot && unseenWakeChat(state.routineRuns, { id: shownBot.id, threadId: shownBot.threadId });
  const previousShownWake = useRef(shownWake);
  useLayoutEffect(() => {
    const previous = previousShownWake.current;
    previousShownWake.current = shownWake;
    // The stream and several /seen replies can settle together in the same render.
    if (shownBot?.unread && previous?.botId === shownBot.id && previous.sourceThreadId === shownBot.threadId &&
        !unseenWakeChat(state.routineRuns, shownBot) && state.routineRuns.some((run) => run.id === previous.id && run.seenAt) &&
        document.visibilityState === "visible" && document.hasFocus()) {
      dispatch({ type: "windowActivated" });
    }
  }, [shownWake, shownBot, state.routineRuns, dispatch]);
  // a wake with a visible reply is settled by the transcript, once that reply is in view
  const ringKey = shownChat ? unseenRunsInChat(state.routineRuns, shownChat.threadId)
    .filter((run) => !run.wakeChat || (run.status === "completed" && !wakeReplyId(run, visibleMessages(shownChat))))
    .map((run) => run.id).join(",") : "";
  // A /seen that never answers must not block the next open or refocus; runs before the settle below.
  useEffect(() => seenPostsRef.current.clear(), [shownChat?.threadId]);
  useEffect(() => {
    if (!ringKey) return;
    const settle = (refocus?: Event) => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      if (refocus) seenPostsRef.current.clear();
      for (const runId of ringKey.split(",")) dispatch({ type: "markRoutineRunSeen", runId });
    };
    settle();
    window.addEventListener("focus", settle);
    document.addEventListener("visibilitychange", settle);
    return () => {
      window.removeEventListener("focus", settle);
      document.removeEventListener("visibilitychange", settle);
    };
  }, [ringKey, dispatch]);

  // Phone browsers discard hidden tabs; the reload paints this instead of the
  // full-screen connecting state while the live snapshot loads.
  useEffect(() => {
    const save = () => {
      saveEnds();
      if (stateRef.current.hydrated) writeSnapshotCache(snapshotToCache(stateRef.current, streamRef.current, replyItems.current));
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") save();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", save);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", save);
    };
  }, []);

  useEffect(() => {
    if (!state.hydrated) return;
    let idle: number | undefined;
    let step: ReturnType<typeof idleSnapshotCache> | undefined;
    const save = (deadline?: IdleDeadline) => {
      step ??= idleSnapshotCache(snapshotToCache(stateRef.current, streamRef.current, replyItems.current));
      if (step(deadline)) step = undefined;
      else idle = window.requestIdleCallback(save);
    };
    // Turning every chat's tail to text can take longer than a frame, so it never runs into a click.
    const timer = setTimeout(() => {
      if (window.requestIdleCallback) idle = window.requestIdleCallback(save);
      else save();
    }, 1500);
    return () => {
      clearTimeout(timer);
      if (idle !== undefined) window.cancelIdleCallback(idle);
    };
  }, [state.hydrated, state.selectedId]);

  // A phone keeps these for its next open; the desktop app loads them from its own PC.
  const faces = [...state.bots.map(bot => botFace(bot) ?? botNotifyIconPath(bot)), (state.config ? state.config.profile : state.cachedProfile)?.avatarUrl].join("\n");
  useEffect(() => {
    if (!window.ogb && state.hydrated) keepFaces(faces.split("\n"));
  }, [state.hydrated, faces]);

  const flushBotPatches = useCallback(
    (botId: string) => botPatchQueue.flush(botId),
    [botPatchQueue],
  );
  const actions = useMemo(
    () => ({ dispatch, reconnectLive, flushBotPatches, refreshInstances, instancesVersion, chatChoice }),
    [dispatch, reconnectLive, flushBotPatches, refreshInstances],
  );
  const value = useMemo(() => ({ state, turnOrigin, ...actions }), [state, turnOrigin, actions]);
  return (
    <StoreContext.Provider value={value}>
      <DispatchContext.Provider value={dispatch}>
        <StreamSourceContext.Provider value={streamSource}>
          <StreamContext.Provider value={peerPreviews.shown}>
            <StateSourceContext.Provider value={stateSource}>
              <StoreActionsContext.Provider value={actions}>
                <ConnectedContext.Provider value={state.connected}>
                  <ReconnectingCueProvider connected={state.connected} hasConnected={state.hasConnected} chatOpen={Boolean(shownChat) || (chatOnScreen && joinedRoomIdOf(state.selectedId) !== null)}>
                    <CatchingUpContext.Provider value={catchingUp}>{children}</CatchingUpContext.Provider>
                  </ReconnectingCueProvider>
                </ConnectedContext.Provider>
              </StoreActionsContext.Provider>
            </StateSourceContext.Provider>
          </StreamContext.Provider>
        </StreamSourceContext.Provider>
      </DispatchContext.Provider>
    </StoreContext.Provider>
  );
}

const NO_FIELDS: readonly (keyof AppState)[] = [];

/** With `fields` the component re-renders only when one of them changes; without, on every state change. */
export function useStore<K extends keyof AppState>(fields: readonly K[]): StoreActions & { state: Pick<AppState, K> };
export function useStore(): Store;
export function useStore(fields?: readonly (keyof AppState)[]) {
  const actions = useContext(StoreActionsContext);
  if (!actions) throw new Error("useStore outside provider");
  const picked = useStoreSelect((state) => Object.fromEntries((fields ?? NO_FIELDS).map((key) => [key, state[key]])), sameFields);
  const whole = fields ? null : use(StoreContext);
  return whole ?? { ...actions, state: picked };
}

/** What this chat's working line counts from; a turn in another chat does not re-render the reader. */
export function useTurnClock(threadId: string) {
  const source = useContext(StateSourceContext);
  if (!source) throw new Error("useTurnClock outside provider");
  return useStoreSelect(() => source.turnOrigin(threadId));
}

/** Whether the PC being viewed answers now; true for a screen shown outside the store. */
export function useConnected() {
  return useContext(ConnectedContext);
}

export function useEngineLoginRefresh(waiting: boolean, onRefresh: (instances: InstanceInfo[]) => void) {
  const store = useContext(StoreActionsContext);
  const refreshRef = useRef(onRefresh);
  refreshRef.current = onRefresh;
  useEffect(() => {
    if (!waiting) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refreshInstances = async () => {
      const version = store?.instancesVersion.current;
      try {
        const { instances } = await api("/api/instances");
        // A reply older than a live frame is dropped, but the poll goes on: only it ends a failed or cancelled sign-in.
        if (active && version === store?.instancesVersion.current) {
          store?.dispatch({ type: "instances", instances, preserveRateLimits: true });
          refreshRef.current(instances);
        }
      } catch {}
      if (active) timer = setTimeout(refreshInstances, 2000);
    };
    timer = setTimeout(refreshInstances, 2000);
    return () => { active = false; clearTimeout(timer); };
  }, [waiting, store?.dispatch]);
}

/** dispatch alone: unlike useStore, it does not re-render on every state change. */
export function useStoreDispatch() {
  const dispatch = useContext(DispatchContext);
  if (!dispatch) throw new Error("useStoreDispatch outside provider");
  return dispatch;
}

export function useOptionalStoreDispatch() {
  return useContext(DispatchContext);
}

const TIME_FORMATS = { time: { hour: "numeric", minute: "2-digit" }, weekday: { weekday: "long" }, date: { dateStyle: "short" } } as const;
const timeFormats = new Map<string, Intl.DateTimeFormat>();
const zoneProbes = [new Date(Date.UTC(2026, 0, 15)), new Date(Date.UTC(2026, 6, 15))];
let timeFormatsZone = "";

export function formatTime(at: number, locale?: string, as: keyof typeof TIME_FORMATS = "time") {
  if (!isRealTime(at)) return "";
  // a formatter keeps the time zone it was built in
  const zone = zoneProbes.map((d) => d.getTimezoneOffset()).join();
  if (zone !== timeFormatsZone) {
    timeFormats.clear();
    timeFormatsZone = zone;
  }
  const key = `${as} ${locale || ""}`;
  let format = timeFormats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(locale || [], TIME_FORMATS[as]);
    timeFormats.set(key, format);
  }
  return format.format(at);
}

export function formatDateTime(at: number, locale?: string) {
  return isRealTime(at) ? new Date(at).toLocaleString(locale || []) : "";
}
