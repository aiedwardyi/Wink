import type { MausMotion } from "@/lib/mascot";
import type { NotificationTarget } from "@/lib/notify";
import { isLiveArrival, isShortVersion, isShownMessage } from "@/lib/shown-message";
import { lastNews } from "@/lib/unread";
import { canAnswerBotCard, canAnswerCard, updateOpenRequests, type CardAnswerGate } from "@/lib/open-question";
import { joinedRoomIdOf } from "@/lib/team-rooms";
import { routineChatOnScreen, unseenWakeChat } from "@/lib/routine-ring";
import { sameModelSelection } from "../../shared/model-selection";
import { previewMessages } from "./store";
import type { Action, AppState, Bot, ConfigStatus, ConfigStatusFrame, Group, Message, ModelSelection, NotificationRoutingState, OptionCardData, QueueReceiptSnapshot, TerminalAttention, TerminalAttentionMap } from "./store-types";

/** What the UI shows as chosen: a mid-reply pick wins over the running model. */
export const shownModelSelection = (bot: Pick<Bot, "modelSelection" | "pendingModelSelection">): ModelSelection =>
  bot.pendingModelSelection ?? bot.modelSelection;

/** A pick on a row of the bot: a running reply keeps its model. */
export const withModelPick = (bot: Pick<Partial<Bot>, "modelSelection" | "busy">, pick: ModelSelection): Pick<Partial<Bot>, "modelSelection" | "pendingModelSelection"> =>
  bot.busy ? { pendingModelSelection: bot.modelSelection && sameModelSelection(bot.modelSelection, pick) ? null : pick } : { modelSelection: pick, pendingModelSelection: null };

export function terminalAttentionKey(botId: string, sessionId: string): string {
  return `${botId}:${sessionId}`;
}

export function terminalAttentionForBot(attention: TerminalAttentionMap, botId: string): TerminalAttention | null {
  let latest: TerminalAttention | null = null;
  for (const candidate of Object.values(attention)) {
    if (candidate.botId !== botId || (latest && candidate.receivedAt < latest.receivedAt)) continue;
    latest = candidate;
  }
  return latest;
}

/** A bot's open panes. An older PC still names them by its chat. */
export const terminalPanesForBot = (threads: AppState["terminalThreads"], bot: Pick<Bot, "id" | "threadId">) => threads?.[bot.id] ?? threads?.[bot.threadId];

export function terminalAttentionCount(attention: TerminalAttentionMap): number {
  return Object.keys(attention).length;
}

type RowLinks = { ids: Set<string>; parents: Set<string | null | undefined> };
const linksOf = new WeakMap<readonly Message[], RowLinks>();

function rowLinks(messages: readonly Message[]): RowLinks {
  let links = linksOf.get(messages);
  if (!links) linksOf.set(messages, links = { ids: new Set(messages.map((row) => row.id)), parents: new Set(messages.map((row) => row.parentId)) });
  return links;
}

/** The new rows take the links along: missed rows land one by one, and each would read the whole chat for its own. */
function handRowLinks(before: readonly Message[], after: readonly Message[], added?: Message) {
  const links = linksOf.get(before);
  if (!links) return;
  linksOf.delete(before);
  linksOf.set(after, links);
  if (added) {
    links.ids.add(added.id);
    links.parents.add(added.parentId);
  }
}

function messageIsAncestor(messages: readonly Message[], childId: string, ancestorId: string): boolean {
  const byId = new Map(messages.map((message) => [message.id, message]));
  const seen = new Set<string>();
  let current = byId.get(childId);
  while (current?.parentId && !seen.has(current.id)) {
    seen.add(current.id);
    if (current.parentId === ancestorId) return true;
    current = byId.get(current.parentId);
  }
  return false;
}

export function configStatusFromFrame(frame: ConfigStatusFrame): ConfigStatus {
  return {
    xai: frame.xai,
    gemini: frame.gemini,
    liveCall: frame.liveCall,
    openaiCompat: frame.openaiCompat,
    composio: frame.composio,
    box: frame.box,
    vps: frame.vps,
    rooms: frame.rooms,
    usageOrder: frame.usageOrder,
    localVm: frame.localVm,
    tts: frame.tts,
    imageGen: frame.imageGen,
    anthropic: frame.anthropic,
    vertex: frame.vertex,
    customKeys: frame.customKeys,
    profile: frame.profile,
    features: frame.features,
  };
}

function holdStopping(
  state: AppState,
  reported: ReadonlyArray<{ id: string; busy?: boolean; activity?: Bot["activity"] }>,
): AppState {
  let next = state;
  for (const bot of reported) {
    const hold = next.stoppingBots[bot.id];
    if (!hold) continue;
    if (bot.busy === false) {
      const { [bot.id]: _released, ...stoppingBots } = next.stoppingBots;
      next = { ...next, stoppingBots };
      continue;
    }
    if (bot.busy === true) {
      next = { ...next, stoppingBots: { ...next.stoppingBots, [bot.id]: { ...hold, busy: true, activity: bot.activity } } };
    }
    next = updateBot(next, bot.id, (current) => ({
      ...current,
      busy: false,
      activity: current.activity === "working" ? "idle" : current.activity,
    }));
  }
  return next;
}

const MAX_CONSUMED_QUEUE_IDS = 64;

function rememberConsumedQueueId(
  consumed: AppState["consumedQueueIds"],
  queueId: string,
): AppState["consumedQueueIds"] {
  const next = { ...consumed, [queueId]: true as const };
  const overflow = Object.keys(next).length - MAX_CONSUMED_QUEUE_IDS;
  if (overflow > 0) {
    for (const id of Object.keys(next).slice(0, overflow)) delete next[id];
  }
  return next;
}

/** A replacement snapshot can contain the canonical user line after this
 * window missed its queue-drain frame. Remove any matching chip and retain a
 * short tombstone so a slower POST continuation cannot add the chip back. */
function reconcileSnapshotQueues(
  state: AppState,
  conversations: QueueReceiptSnapshot[],
): AppState {
  const landed: Array<{ queueId: string; at: number }> = [];
  for (const conversation of conversations) {
    for (const message of conversation.messages ?? []) {
      if (message.queueId) landed.push({ queueId: message.queueId, at: message.at });
    }
  }
  if (landed.length === 0) return state;

  const landedIds = new Set(landed.map((entry) => entry.queueId));
  const pendingQueued: AppState["pendingQueued"] = {};
  for (const [threadId, entries] of Object.entries(state.pendingQueued)) {
    const waiting = entries.filter((entry) => !landedIds.has(entry.queueId));
    if (waiting.length > 0) pendingQueued[threadId] = waiting;
  }

  let consumedQueueIds = state.consumedQueueIds;
  // Preserve the newest receipts when a large historical snapshot contains
  // more than the bounded tombstone window.
  landed.sort((left, right) => left.at - right.at);
  for (const entry of landed) {
    consumedQueueIds = rememberConsumedQueueId(consumedQueueIds, entry.queueId);
  }
  return { ...state, pendingQueued, consumedQueueIds };
}

/** The config's profile, or the last launch's until the config answers; null while neither is known. */
export function shownProfile(state: Pick<AppState, "config" | "cachedProfile">): { profile: ConfigStatus["profile"] } | null {
  if (state.config) return { profile: state.config.profile };
  return state.cachedProfile ? { profile: state.cachedProfile } : null;
}

/** The exact conversation currently on screen. A focused window is not
 * enough to suppress an alert when its actionable card is in another task. */
export function visibleNotificationThread(
  state: NotificationRoutingState & Pick<AppState, "selectedId">,
): string | null {
  return (
    state.bots.find((candidate) => candidate.id === state.selectedId)?.threadId ??
    state.groups.find((candidate) => candidate.id === state.selectedId)?.threadId ??
    (joinedRoomIdOf(state.selectedId) ? state.selectedId : null)
  );
}

/** A reply pulled from another PC is history, not a fresh answer; a stopped one was cut off on purpose. */
export function autoSpeaks(frame: { imported?: boolean; replayed?: boolean; message?: { role?: string; text?: string; summarized?: boolean; replySource?: string; stopped?: boolean } }): boolean {
  return isLiveArrival(frame) && !frame.message?.stopped && Boolean(frame.message?.text?.trim() && isShownMessage(frame.message) && !isShortVersion(frame.message));
}

/** Marked unread by hand, it stays so until another line comes. */
export function unreadByHand(bot: Pick<Bot, "messages" | "activeLeafId" | "hasMore" | "unreadFromId" | "unreadAfterId">): boolean {
  return lastNews(previewMessages(bot)) === (bot.unreadAfterId ?? bot.unreadFromId);
}

/** A conversation on an unfocused or hidden window is not being read, even
 * if it is the one on screen - an idle client watching over someone's
 * shoulder must not silently clear the badge the active device hasn't seen. */
export function shouldClearSelectedUnread(
  state: Pick<AppState, "selectedId" | "workspaceOpen" | "appSettingsOpen" | "pluginsOpen"> & Partial<Pick<AppState, "bots" | "groups" | "routineRuns">>,
  owner: { id: string; threadId?: string; unread?: boolean; unreadFromId?: string; unreadAfterId?: string },
  windowActive: boolean,
): boolean {
  const bot = state.bots?.find((candidate) => candidate.id === owner.id);
  const chat = bot ?? state.groups?.find((candidate) => candidate.id === owner.id);
  return Boolean(
    owner.unread &&
      windowActive &&
      routineChatOnScreen(state) &&
      state.selectedId === owner.id &&
      (!owner.threadId || !chat || chat.threadId === owner.threadId) &&
      !(bot && unreadByHand({ ...bot, unreadFromId: owner.unreadFromId, unreadAfterId: owner.unreadAfterId })) &&
      !(bot && state.routineRuns && unseenWakeChat(state.routineRuns, bot)),
  );
}

// A room's approval/question notification carries the asker bot with the
// GROUP's thread id; asking the bot to switch to that thread would 404.
// Open the room itself. A thread that is neither a room nor one of the
// bot's own lands on a plain bot select instead of an error banner.
function notificationOwner(state: NotificationRoutingState, target: NotificationTarget) {
  return notificationGroup(state, target) ?? state.bots.find((candidate) => candidate.id === target.botId);
}

function notificationGroup(state: NotificationRoutingState, target: NotificationTarget) {
  return state.groups.find(
    (candidate) =>
      candidate.threadId === target.threadId ||
      (candidate.tasks ?? []).some((task) => task.threadId === target.threadId),
  );
}

/** `next`, or `held` when every row is the one already held, so an answer without news redraws nothing. */
export function heldRows<T>(held: T[], next: T[]): T[] {
  return held.length === next.length && next.every((row, i) => row === held[i]) ? held : next;
}

/** Whether two answers from the PC say the same. */
export const sameAnswer = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

function updateBot(state: AppState, botId: string, fn: (b: Bot) => Bot): AppState {
  const bots = heldRows(state.bots, state.bots.map((b) => (b.id === botId ? fn(b) : b)));
  return bots === state.bots ? state : { ...state, bots };
}

function withMascotMotion(
  state: AppState,
  botId: string,
  kind: Exclude<MausMotion, "none">,
): AppState {
  // Only the open chat draws it; before a pick, any bot may be the open one.
  if (state.selectedId && state.selectedId !== botId) return state;
  return {
    ...state,
    mascotMotion: {
      botId,
      nonce: (state.mascotMotion?.nonce ?? 0) + 1,
      kind,
    },
  };
}

function patchCard(state: AppState, botId: string, messageId: string, patch: Partial<OptionCardData>): AppState {
  return updateBot(state, botId, (b) => ({
    ...b,
    messages: b.messages.map((m) =>
      m.id === messageId && m.card ? { ...m, card: { ...m.card, ...patch } } : m,
    ),
  }));
}

export function patchGroupMessage(messages: Message[], id: string, patch: (row: Message) => Message) {
  const index = messages.findIndex(row => row.id === id);
  if (index < 0) return messages;
  const changed = patch(messages[index]);
  const next = messages.with(index, changed);
  updateOpenRequests(messages, next, changed);
  return next;
}

function patchGroupCard(state: AppState, groupId: string, messageId: string, patch: Partial<OptionCardData>): AppState {
  return {
    ...state,
    groups: state.groups.map((g) =>
      g.id === groupId
        ? { ...g, messages: patchGroupMessage(g.messages, messageId, m => m.card ? { ...m, card: { ...m.card, ...patch } } : m) }
        : g,
    ),
  };
}

/** First-run quiz still sitting on this bot's thread. */
function openOnboardingCard(bot: Bot): Message | undefined {
  return bot.messages.find(
    (message) =>
      message.kind === "options" && message.card && !message.card.requestId && !message.card.askUser && !message.card.dismissed,
  );
}

function dismissOnboardingCard(state: AppState, botId: string): AppState {
  const bot = state.bots.find((candidate) => candidate.id === botId);
  const quiz = bot ? openOnboardingCard(bot) : undefined;
  return quiz ? patchCard(state, botId, quiz.id, { dismissed: true }) : state;
}

function holdOlderPatch(state: AppState, conversation: Bot | Group, message: Message): AppState {
  const switching = state.preSwitchMessageIds["memberIds" in conversation ? `group:${conversation.id}` : conversation.id];
  if ((!conversation.hasMore && !switching) || conversation.messages.some((m) => m.id === message.id)) return state;
  const thread = { ...state.olderPatches[conversation.threadId], [message.id]: message };
  return { ...state, olderPatches: { ...state.olderPatches, [conversation.threadId]: thread } };
}

/** Newest screen frames whose pixels stay in memory per thread. */
const MAX_KEPT_SCREEN_FRAMES = 8;

// base64 screen frames are big; a long computer-use history would grow memory
// without bound. Strip older pixels (the message row survives as a placeholder).
function keepNewestScreenFrames(messages: Message[]): Message[] {
  const withPng = messages.filter((m) => m.kind === "screen" && m.png && !m.shown);
  const excess = withPng.length - MAX_KEPT_SCREEN_FRAMES;
  if (excess <= 0) return messages;
  const dropIds = new Set(withPng.slice(0, excess).map((m) => m.id));
  return messages.map((m) => (dropIds.has(m.id) ? { ...m, png: undefined } : m));
}

/** Messages per conversation a reload paints before the live snapshot lands. */
export const CACHED_TAIL_MESSAGES = 50;

function cachedTail(messages: Message[]): Message[] {
  return messages.slice(-CACHED_TAIL_MESSAGES).map((m) => (m.png ? { ...m, png: undefined } : m));
}

function answeringBot(state: AppState, action: Extract<Action, { type: "answerCard" }>) {
  const bot = state.bots.find((candidate) => candidate.id === action.botId);
  if (!bot || (action.view && action.view.threadId !== bot.threadId) || state.preSwitchMessageIds[bot.id]?.has(action.messageId)) return;
  if (canAnswerBotCard(bot, action.messageId, action.view?.messages)) return bot;
}

function applyAnswerCard(state: AppState, action: Extract<Action, { type: "answerCard" }>): AppState {
  const bot = answeringBot(state, action);
  if (!bot) return state;
  const loaded = bot.messages.find((message) => message.id === action.messageId);
  const asked = loaded ?? action.view?.messages.find((message) => message.id === action.messageId);
  const card = asked?.card;
  const patch: Partial<OptionCardData> = { answered: action.answer };
  // talking past the first-run quiz hides it; live asks stay until
  // resolved, and an ask_user question reads as answered, not dismissed
  if (!card?.requestId && !card?.askUser) patch.dismissed = true;
  const next = loaded || !asked?.card
    ? patchCard(state, action.botId, action.messageId, patch)
    : holdOlderPatch(state, bot, { ...asked, card: { ...asked.card, ...patch } });
  return withMascotMotion(next, action.botId, "working");
}

function applyReopenCard(state: AppState, action: Extract<Action, { type: "reopenCard" }>): AppState {
  const bot = state.bots.find((candidate) => candidate.id === action.botId && candidate.threadId === action.threadId);
  const row = bot?.messages.find((m) => m.id === action.messageId);
  const next = row?.card?.answered === action.answer ? patchCard(state, action.botId, action.messageId, { answered: undefined }) : state;
  const older = state.olderPatches[action.threadId]?.[action.messageId];
  if (older?.card?.answered !== action.answer) return next;
  const thread = { ...state.olderPatches[action.threadId] };
  delete thread[action.messageId];
  return { ...next, olderPatches: { ...next.olderPatches, [action.threadId]: thread } };
}

function claimCardAnswer(
  state: AppState,
  action: Action,
  gate: CardAnswerGate,
): boolean {
  if (action.type === "answerCard") {
    const bot = answeringBot(state, action);
    return !!bot && gate.claim(bot.threadId, action.messageId, bot);
  }
  if (action.type === "answerGroupCard") {
    const room = state.groups.find((group) => group.id === action.groupId);
    const messages = action.view?.messages ?? room?.messages;
    const asked = messages?.find((message) => message.id === action.messageId);
    if (!room || (action.view && action.view.threadId !== room.threadId) || !asked || !canAnswerCard(messages!, asked.id) || !canAnswerCard(room.messages, asked.id)) return false;
    if (state.acceptedSends[room.threadId]?.some((send) => send.posting && send.answersCard === asked.id)) return false;
    return gate.claim(room.threadId, asked.id);
  }
  return true;
}

export { messageIsAncestor, rowLinks, handRowLinks, holdStopping, rememberConsumedQueueId, reconcileSnapshotQueues, notificationOwner, notificationGroup, updateBot, withMascotMotion, patchCard, patchGroupCard, openOnboardingCard, dismissOnboardingCard, holdOlderPatch, keepNewestScreenFrames, cachedTail, applyAnswerCard, applyReopenCard, claimCardAnswer };
