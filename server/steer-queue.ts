// Waiting user sends stay off the active transcript until the bot is idle.
// Room waits keep live callbacks; their user lines are already in the transcript.
// A user Stop hands waiting sends back; stopping a group discards its room waits.

import { laneKey } from "./room-lane.ts";
import { moveMentionPicks } from "../shared/mention-picks.ts";
import { answersQuestion, shownAnswer } from "../shared/open-question.ts";
import { saveField } from "../shared/saved-field.ts";
import { mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import type { CallTag } from "../shared/live-call.ts";
import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { EFFORT_LEVELS, newId, type ModelSelection, type ProviderInstance } from "./contracts.ts";
import { saveOnStartup } from "./save-defer.ts";
import { parseJson } from "./schema.ts";
import type { BotRecord, Message, Store } from "./store.ts";
import { switchHeld } from "./pending-model.ts";
import { keptPasted } from "./send-idempotency.ts";
import { syncHold } from "./sync-hold.ts";

/** The slice of Store this module needs — narrow so tests can fake it. */
export interface SteerStore {
  bot(id: string): BotRecord | null;
  messagesFor(threadId: string): Message[];
  row: Store["row"];
  findLast?: Store["findLast"];
  activePath?: Store["activePath"];
  activePathBack?: Store["activePathBack"];
  appendMessage(threadId: string, message: Omit<Message, "id" | "at">): Message;
  patchMessage(threadId: string, messageId: string, patch: Partial<Message>): Message | null;
  oldFileWaits?: Store["oldFileWaits"];
}

export type RetryAccount = { id: string; generation: number };

export function retryAccountFor(instance?: ProviderInstance | null): RetryAccount | undefined {
  if (instance?.instanceId) return { id: instance.instanceId, generation: instance.account?.generation ?? 0 };
}

interface SteerItem {
  kind?: "steer";
  messageId: string;
  seq: number;
  text: string;
  prompt: string;
  replyToId?: string;
  sendId?: string;
  pasted?: Message["pasted"];
  peerPicks?: Message["peerPicks"];
  after?: boolean;
  promoted?: boolean;
  // A dispatch is process-local. A restored promotion has no live interrupt target.
  interruptDispatch?: number | null;
  selection?: ModelSelection;
  retryAccount?: RetryAccount;
  syncUntil?: number | "caught-up";
  call?: CallTag;
  answersCard?: string;
  previousAnswers?: string[];
  releaseCard?: (held: SteerItem) => void;
  actedAt?: number;
  waited?: boolean;
  sendSeq?: number;
  sentAfterId?: string | null;
  /** The row a line keeps while it waits again. */
  rowId?: string;
  read?: "pending" | "confirmed";
}

/** A pending ask alone, or the exact answer a handoff follows. */
export type ChainAsk = string | { askId?: string; answerId: string };

function sameChain(left?: ChainAsk, right?: ChainAsk) {
  if (typeof left !== "object" || typeof right !== "object") return left === right;
  return left.askId === right.askId && left.answerId === right.answerId;
}

interface RoomItem extends RoomDrain {
  kind: "room";
  messageId: string;
  turnRootId?: string;
}

type QueueItem = SteerItem | RoomItem;

interface QueueEntry {
  /** Kept beside the threadId because the settle that frees the bot can
   * happen on a DIFFERENT thread (a room turn) — drain matches on "this
   * queue's bot is idle now", which needs the bot, not the settling thread. */
  botId: string;
  threadId: string;
  items: QueueItem[];
}

const queues = new Map<string, QueueEntry>(); // botId + threadId → waiting work
const cancelledSendIds = new Set<string>();
let unsavedStop = false;
let unreadStops = false;
const runningSendIds = new Map<string, { sendId?: string; queueId?: string; lineId?: string }>();
const pendingDrainedSends = new Map<string, { botId: string; threadId: string; sendId?: string }>();
const promoting = new Map<string, string>();
/** `held`: the engine accepted the line but has not said whether it read it. */
type Handoff = { botId: string; threadId: string; item: SteerItem; taken: boolean; held?: boolean; message?: Message };
const handoffs = new Map<string, Handoff>();
/** Keep a send off the running queue until its owner and Stop record are known. */
let unread: Array<{ botId: string; threadId: string; items: SteerItem[]; offeredTo?: string }> = [];
let queueSeq = 0;

/** Same shape as parseSendId — client sendIds are UUIDs, not a `send_` prefix. */
const SEND_ID_SHAPE = /^[A-Za-z0-9_-]{16,80}$/;

const QUEUE_FILE = join(DATA_DIR, "queued-sends.json");
const STOP_FILE = join(DATA_DIR, "stopped-sends.json");
const savedQueueSchema = z.array(z.object({
  botId: z.string(),
  threadId: z.string(),
  /** Sends taken back, in a row of their own: an older version skips a row without a bot. */
  cancelled: z.array(z.string()).optional(),
  offeredTo: z.string().optional(),
  items: z.array(z.object({
    messageId: z.string(),
    seq: z.number().int().nonnegative(),
    text: z.string(),
    prompt: z.string(),
    replyToId: z.string().optional(),
    sendId: z.string().optional(),
    pasted: z.array(z.tuple([z.number(), z.number()])).optional(),
    peerPicks: z.array(z.object({ id: z.string(), at: z.number().int().nullable(), name: z.string().optional() })).optional(),
    after: z.boolean().optional(),
    promoted: z.boolean().optional(),
    interruptDispatch: z.number().nullable().transform(() => null).optional(),
    retryAccount: z.object({ id: z.string(), generation: z.number().int().nonnegative() }).optional(),
    selection: z.object({ instanceId: z.string(), model: z.string(), effort: z.enum(EFFORT_LEVELS).optional(), mode: z.enum(["automatic", "pinned"]).optional() }).optional(),
    syncUntil: z.union([z.literal("caught-up"), z.number().finite().nonnegative()]).optional(),
    call: z.object({ id: z.string(), voice: z.literal(true).optional(), order: z.literal(true).optional(), ask: z.literal(true).optional() }).optional(),
    answersCard: z.string().optional(),
    previousAnswers: z.array(z.string()).optional(),
    actedAt: z.number().finite().nonnegative().optional(),
    // a send saved before waited was recorded drew where it landed
    waited: z.boolean().default(true),
    sendSeq: z.number().int().positive().optional(),
    sentAfterId: z.string().nullable().optional(),
    rowId: z.string().optional(),
    read: z.enum(["pending", "confirmed"]).optional(),
  })),
}));

function saveQueuedSends(): void {
  const unsent = (entry: QueueEntry) => {
    const items = entry.items.filter((item) => !isRoomItem(item) && !isSendCancelled(item.sendId) && !handoffs.has(item.messageId));
    return items.length ? [{ botId: entry.botId, threadId: entry.threadId, items }] : [];
  };
  const pending = [...queues.values()].flatMap(unsent);
  // An older reader skips a receipt without a bot instead of sending it again.
  const receipts = [...handoffs.values()].filter(({ item }) => !isSendCancelled(item.sendId))
    .map(({ botId, threadId, item }) => ({ botId: "", threadId, offeredTo: botId, items: [item] }));
  const saved = [...pending, ...unread, ...receipts];
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileAtomic(QUEUE_FILE, JSON.stringify(cancelledSendIds.size ? [...saved, { botId: "", threadId: "", items: [], cancelled: [...cancelledSendIds] }] : saved), { mode: 0o600 });
  unsavedStop = false;
  syncHold.watch(pending.flatMap(({ threadId, items }) => items.flatMap((item) => "syncUntil" in item && item.syncUntil !== undefined ? [{ threadId, until: item.syncUntil }] : [])));
}

// The last queue file can still name these sends if its replacement fails.
function saveCancellation(ids: string[]) {
  unsavedStop = true;
  if (unreadStops) return saveQueuedSends();
  mkdirSync(DATA_DIR, { recursive: true });
  try {
    writeFileAtomic(STOP_FILE, JSON.stringify([...new Set([...cancelledSendIds, ...ids])]), { mode: 0o600 });
  } catch (error) {
    saveQueuedSends();
    throw error;
  }
  saveQueuedSends();
  rmSync(STOP_FILE, { force: true });
}

function saveQueueAfterAppend(clearStops = false): void {
  try {
    saveQueuedSends();
    if (clearStops) rmSync(STOP_FILE, { force: true });
  } catch (error) {
    console.warn(`[queue] Could not save queue cleanup: ${error}`.replace(/\s+/g, " "));
  }
}

/** Decided when the send was held (an older save loads as waited), never re-derived here. */
const waits = (item: Pick<SteerItem, "waited">) => item.waited || undefined;

/** A record that will not read never stops the start, and a line it may name is not sent again. */
function recorded(store: Partial<Pick<Store, "taskPacket">>, threadId: string, lineId: string): boolean {
  try {
    return store.taskPacket?.(threadId)?.instructionId === lineId;
  } catch {
    return true;
  }
}

export function initializeSteerQueue(store: Pick<Store, "bot" | "taskByThread" | "messagesFor" | "row" | "rowsFrom" | "activePathBack" | "patchMessage" | "appendMessage" | "onChange" | "activePath"> & Partial<Pick<Store, "botsFile" | "taskPacket" | "findLastOnPath">>, drain?: () => void, enabled?: () => boolean, arriving?: (folder: string, threadId: string) => boolean | undefined): void {
  if (drain) syncHold.initialize(drain, enabled, arriving);
  let pending: z.infer<typeof savedQueueSchema>;
  try {
    pending = savedQueueSchema.parse(parseJson(readFileSync(QUEUE_FILE, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      const badFile = join(DATA_DIR, `queued-sends.bad-${Date.now()}.json`);
      let recovery = `moved to ${badFile}`;
      try {
        renameSync(QUEUE_FILE, badFile);
      } catch (renameError) {
        recovery = `quarantine failed: ${renameError}`;
      }
      console.warn(`[queue] Could not load waiting sends; ${recovery}; starting empty: ${error}`.replace(/\s+/g, " "));
    }
    pending = [];
  }
  queues.clear();
  handoffs.clear();
  unread = [];
  let stopped: string[] = [];
  unreadStops = !saveOnStartup(() => {
    try {
      stopped = z.array(z.string()).parse(parseJson(readFileSync(STOP_FILE, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  });
  const withdrawn = new Set(stopped);
  for (const entry of pending) for (const id of entry.cancelled ?? []) rememberCancelledSend(id);
  for (const id of stopped) rememberCancelledSend(id);
  for (const entry of pending) {
    entry.items = entry.items.filter(item => !withdrawn.has(item.messageId) && !(item.sendId && withdrawn.has(item.sendId)));
    for (const item of entry.items) queueSeq = Math.max(queueSeq, item.seq);
    const owner = entry.offeredTo ?? entry.botId;
    if (unreadStops) {
      if (entry.items.length) unread.push(entry);
      continue;
    }
    if (!store.bot(owner) || !store.taskByThread(owner, entry.threadId)) {
      if (store.botsFile === "unreadable" && entry.items.length) unread.push(entry);
      continue;
    }
    if (entry.offeredTo) {
      for (const item of entry.items) {
        const receipt = { botId: owner, threadId: entry.threadId, item, taken: item.read === "confirmed" };
        if (!saveOnStartup(() => item.read === "pending" ? restoreUnread(store, receipt) : restoreHandoff(store, receipt))) {
          unread.push({ ...entry, items: [item] });
        }
      }
      continue;
    }
    // the app closed between saving the item and marking its row
    for (const item of entry.items) {
      const row = item.rowId && store.row(entry.threadId, item.rowId);
      if (row && row.queueId !== item.messageId) store.patchMessage(entry.threadId, row.id, { queueId: item.messageId, ...(row.quick ? { quick: { state: "handoff" } } : { steered: undefined, queued: true }) });
    }
    // or between adding a line to the chat and putting it on the task record
    const last = store.findLastOnPath?.(entry.threadId, () => true);
    if (last?.role === "user" && !last.steered && !last.queued && !last.quick && entry.items.some((item) => item.messageId === last.queueId) && !recorded(store, entry.threadId, last.id)) {
      store.patchMessage(entry.threadId, last.id, { queued: true });
    }
    // a line's rows all sit after the one its sender saw last
    const after = entry.items.flatMap((item) => item.rowId ?? item.sentAfterId ?? []).filter((id) => store.row(entry.threadId, id));
    const messages = after.length === entry.items.length ? store.rowsFrom(entry.threadId, new Set(after)) : store.messagesFor(entry.threadId);
    // a line saved by an earlier version does not name its row
    for (const item of entry.items) item.rowId ??= messages.find((message) => showsQueued(message, item.messageId))?.id;
    // an edit puts a line back in line while the older version keeps its row, so only the open version's rows count
    const ids = new Set(messages.map(({ id }) => id));
    const path: Message[] = [];
    for (const row of store.activePathBack(entry.threadId)) {
      if (!ids.has(row.id)) break;
      path.push(row);
    }
    // a requeued row still waits for its item until the fold clears the flag
    const items = entry.items.filter((item) => !path.some((message) => item.sendId && message.sendId === item.sendId && !(message.queued && message.queueId === item.messageId)) &&
      !messages.some((message) => !message.queued && message.queueId === item.messageId && message.quick?.state !== "handoff"));
    for (const item of items) {
      const row = waitingRow(store, entry.threadId, item.messageId, item.rowId);
      item.replyToId ??= row?.replyToId;
      if (!item.peerPicks && row?.peerPicks) item.peerPicks = moveMentionPicks(row.peerPicks, row.text ?? "", item.text, []);
      for (const edit of queuedEdits(store, entry.threadId, item, row)) store.patchMessage(entry.threadId, edit.id, edit);
      trackQueuedCard(store, entry.threadId, item);
    }
    if (items.length) queues.set(entryKey(entry.botId, entry.threadId), { ...entry, items });
  }
  if (pending.length || stopped.length) saveQueueAfterAppend(stopped.length > 0);
  store.onChange((change) => {
    if (change.type !== "bot.deleted" && change.type !== "thread.deleted") return;
    let changed = false;
    for (const [id, receipt] of handoffs) {
      if (change.type === "bot.deleted" ? receipt.botId !== change.botId : receipt.threadId !== change.threadId) continue;
      handoffs.delete(id);
      changed = true;
    }
    for (const [key, entry] of queues) {
      if (change.type === "bot.deleted" ? entry.botId !== change.botId : entry.threadId !== change.threadId) continue;
      queues.delete(key);
      changed = true;
    }
    if (changed) saveQueuedSends();
  });
}

function rememberCancelledSend(id: string): void {
  if (!id) return;
  cancelledSendIds.add(id);
}

function entryKey(botId: string, threadId: string): string {
  return `${botId}\n${threadId}`;
}

export interface QueuedSteer {
  id: string;
  skipped?: true;
  cancelled?: true;
}

export type CancelSteerResult =
  | { cancelled: true; send?: ReturnedSend }
  | { cancelled: false; running: true }
  | { cancelled: false; running: false };

export function markSendCancelled(sendId: string): void {
  rememberCancelledSend(sendId);
  saveCancellation([sendId]);
}

// When a chat row cannot record Stop, its id lives with the other withdrawals.
export function stopReplyRow(id: string, save: () => void, failures: unknown[]): void {
  try {
    save();
  } catch (error) {
    failures.push(error);
    try { markSendCancelled(id); } catch (saveError) { failures.push(saveError); }
  }
}

export function isSendCancelled(sendId: string | undefined): boolean {
  return Boolean(sendId && cancelledSendIds.has(sendId));
}

export function markSendRunning(botId: string, sendId: string | undefined, queueId?: string, lineId?: string): void {
  if (sendId || queueId || lineId) runningSendIds.set(botId, { sendId, queueId, lineId });
  else runningSendIds.delete(botId);
}

/** The person's line the bot's own turn answers. */
export const runningLine = (botId: string) => runningSendIds.get(botId)?.lineId;

/** A turn nobody typed answers the first line that joins it. */
export function joinRunning(botId: string, lineId: string): void {
  const running = runningSendIds.get(botId);
  if (!running?.lineId) runningSendIds.set(botId, { ...running, lineId });
}

export function clearSendRunning(botId: string): void {
  runningSendIds.delete(botId);
}

export interface RoomDrain {
  /** The teammate's message this ask came with: its bots answer in order. */
  round?: string;
  /** The post that tagged the bot; `entryId`: its log entry in a shared group. */
  post?: { attended: boolean; messageId?: string; entryId?: string };
  /** The turn that wrote the post: the bot takes its place in line once that is over. */
  after?: Promise<void>;
  groupId: string;
  hop: number;
  rootId?: string;
  cardContinuation?: string;
  onDispatchError?: (message: string) => void;
  /** Stop took it before its turn began. */
  onStopped?: () => void;
  instructionId?: string;
  askId?: string;
  webhook?: boolean;
  /** Traces back to a webhook, so the files its answer links stay on this PC. */
  unshared?: boolean;
  chainAsk?: ChainAsk;
  ready?: () => Promise<boolean>;
  spoken?: Set<string>;
}

export type DrainRun = (
  botId: string,
  threadId: string,
  prompt: string,
  userMessage: Message | null,
  excludeIds: string[],
  room?: RoomDrain,
  retryAccount?: RetryAccount,
) => void | Promise<void>;

/** True while startTurn holds a claim, the bot is already working, or its
 * driver has not yet released the thread of a turn that was stopped. */
export type HasActiveTurn = (botId: string) => boolean;

function entryFor(botId: string, threadId: string): QueueEntry {
  const key = entryKey(botId, threadId);
  const entry = queues.get(key) ?? { botId, threadId, items: [] };
  // A 1:1 thread cannot legitimately change owners. Refuse to merge
  // unrelated queues even if a corrupt caller reuses a thread id. Room
  // threads key per member, so two busy members never share an entry.
  if (entry.botId !== botId) throw new Error("queued task belongs to another bot");
  return entry;
}

function changesModel(running: ModelSelection | undefined, selection?: ModelSelection): boolean {
  return !!selection && (!running || switchHeld({ modelSelection: running, pendingModelSelection: selection }));
}

/** Switching back to the running model must not overtake an earlier switch. */
export function hasQueuedSwitch(bot: BotRecord, threadId: string, selection: ModelSelection, queueId?: string): boolean {
  if (changesModel(bot.modelSelection, selection)) return true;
  for (const item of queues.get(entryKey(bot.id, threadId))?.items ?? []) {
    if (item.messageId === queueId) break;
    if (isRoomItem(item) || isSendCancelled(item.sendId)) continue;
    if (item.retryAccount || changesModel(bot.modelSelection, item.selection) || syncHold.waiting(threadId, item.syncUntil)) return true;
  }
  return false;
}

/** A line that waited out a switch and is still here goes before the ones typed after it. */
export function hasWaitedLine(botId: string, threadId: string, place: number): boolean {
  return Boolean(queues.get(entryKey(botId, threadId))?.items.some((item) => !isRoomItem(item) && item.seq < place && item.waited && !item.after && !isSendCancelled(item.sendId)));
}

/** A line the chat keeps where it was sent goes before the ones the person put behind the reply. */
function insertSteer(botId: string, threadId: string, item: SteerItem) {
  const entry = entryFor(botId, threadId);
  const shown = !item.after && (item.rowId || (!item.waited && item.sendSeq));
  const earlier = entry.items.findLastIndex((held) => !isRoomItem(held) && held.seq < item.seq && (!held.after || held.promoted || promoting.has(held.messageId)));
  const later = entry.items.findIndex((held, at) => at > earlier && !isRoomItem(held) && (held.seq > item.seq || (shown && held.after && !held.promoted)));
  queues.set(entryKey(botId, threadId), { ...entry, items: later < 0 ? [...entry.items, item] : entry.items.toSpliced(later, 0, item) });
}

/** Hold a mid-turn send off the transcript until drain. */
export function queueSteeredMessage(
  botId: string,
  threadId: string,
  text: string,
  options: Partial<Omit<SteerItem, "messageId" | "text" | "kind">> = {},
  store?: CardStore,
): QueuedSteer {
  if (options.sendId && cancelledSendIds.has(options.sendId)) {
    return { id: options.sendId, skipped: true, cancelled: true };
  }
  const id = newId();
  const key = entryKey(botId, threadId);
  const previous = queues.get(key);
  const item: SteerItem = {
    ...options,
    messageId: id,
    seq: options.seq ?? (queueSeq += 1),
    text,
    prompt: options.prompt ?? text,
    waited: Boolean(options.waited || options.after),
  };
  insertSteer(botId, threadId, item);
  try {
    saveQueuedSends();
  } catch (error) {
    if (previous) queues.set(key, previous);
    else queues.delete(key);
    throw error;
  }
  if (store) trackQueuedCard(store, threadId, item);
  return { id };
}

/** Hold a room member's turn until the bot is idle. Same member + thread
 * coalesces to one participation so two room lines while busy cannot
 * double-fire after settle. Team room asks and distinct posted handoffs each keep their turn. */
export function queueRoomParticipation(
  botId: string,
  threadId: string,
  options: Omit<RoomDrain, "hop"> & { hop?: number; turnRootId?: string },
): QueuedSteer {
  const entry = entryFor(botId, threadId);
  // a chain hop folds only into its own ask's chain: a teammate's limits never ride on another's
  const existing = options.askId || options.post ? undefined : entry.items.find((item): item is RoomItem => item.kind === "room" && !item.askId && !item.post &&
    !!item.webhook === !!options.webhook && !!item.unshared === !!options.unshared && sameChain(item.chainAsk, options.chainAsk) && item.turnRootId === options.turnRootId &&
    (!options.turnRootId || item.hop === (options.hop ?? 0)));
  if (existing) {
    // the lower hop keeps its root; a tie goes to the newer participation, rootless included
    if ((options.hop ?? 0) <= existing.hop) existing.rootId = options.rootId;
    existing.hop = Math.min(existing.hop, options.hop ?? 0);
    if (!existing.cardContinuation && options.cardContinuation) {
      existing.cardContinuation = options.cardContinuation;
    }
    existing.onDispatchError ??= options.onDispatchError;
    existing.instructionId ??= options.instructionId;
    // a recovery's recheck and answered set only hold when every participation folded in here carries them
    const [held, added] = [existing.ready, options.ready];
    existing.ready = held && added ? async () => (await held()) || (await added()) : undefined;
    if (!options.spoken) existing.spoken = undefined;
    return { id: existing.messageId };
  }
  const id = newId();
  entry.items.push({
    kind: "room",
    messageId: id,
    groupId: options.groupId,
    hop: options.hop ?? 0,
    rootId: options.rootId,
    turnRootId: options.turnRootId,
    post: options.post,
    ...(options.webhook && { webhook: true }),
    ...(options.unshared && { unshared: true }),
    cardContinuation: options.cardContinuation,
    onDispatchError: options.onDispatchError,
    onStopped: options.onStopped,
    instructionId: options.instructionId,
    ready: options.ready,
    spoken: options.spoken,
    ...(options.askId ? { askId: options.askId } : {}),
    ...(options.chainAsk ? { chainAsk: options.chainAsk } : {}),
  });
  queues.set(entryKey(botId, threadId), entry);
  return { id };
}

export function queuedRoomBotIds(groupId: string, threadId: string, postsOnly = false): string[] {
  return [...queues.values()]
    .filter((entry) => entry.threadId === threadId && entry.items.some((item) => item.kind === "room" && item.groupId === groupId && (!postsOnly || item.post)))
    .map((entry) => entry.botId);
}

// a queued quick handoff's ask row, or a requeued call or promised order row, already shows this line
const showsQueued = (message: Message, queueId: string) => message.queueId === queueId && (message.quick?.state === "handoff" || message.queued === true || Boolean(message.call?.order || message.call?.ask));

function waitingRow(store: Pick<SteerStore, "row">, threadId: string, queueId: string, rowId: string | undefined): Message | undefined {
  const row = rowId ? store.row(threadId, rowId) : undefined;
  return row && (!row.queueId || showsQueued(row, queueId)) ? row : undefined;
}

function queuedAnswer({ text, answersCard }: SteerItem) {
  return shownAnswer({ role: "user", kind: "text", text, answersCard });
}

export function queuedCardAnswer(botId: string, threadId: string, cardId: string) {
  const entry = queues.get(entryKey(botId, threadId));
  const item = entry?.items.find((item): item is SteerItem => !isRoomItem(item) && item.answersCard === cardId && !isSendCancelled(item.sendId));
  if (item) return { queueId: item.messageId, answered: queuedAnswer(item) };
}

/** Its chat's file from before messages.db still does not read, so a line for it stays in the queue. Reading the chat tries the file again. */
function oldFileBlocks(store: SteerStore, threadId: string): boolean {
  if (!store.oldFileWaits?.(threadId)) return false;
  store.messagesFor(threadId);
  return store.oldFileWaits(threadId);
}

function dropSettledCards(store: Pick<SteerStore, "messagesFor" | "activePath" | "activePathBack">, key: string, entry: QueueEntry) {
  const items = entry.items.filter(item => {
    if (isRoomItem(item) || !item.answersCard) return true;
    const rows = store.activePathBack?.(entry.threadId, { paneNotesDeliveredId: item.answersCard }) ?? store.activePath?.(entry.threadId).toReversed() ?? store.messagesFor(entry.threadId).toReversed();
    for (const row of rows) {
      if (row.id === item.answersCard) break;
      if (row.id === item.rowId || row.answersCard !== item.answersCard || !answersQuestion(row) || showsQueued(row, item.messageId)) continue;
      item.releaseCard?.(item);
      return false;
    }
    return true;
  });
  if (items.length === entry.items.length) return;
  entry.items = items;
  if (!items.length) queues.delete(key);
  saveQueueAfterAppend();
}

type CardStore = Pick<Store, "row" | "activePathBack" | "patchMessage">;

function ownsAnswer(item: SteerItem, text: string | undefined) {
  return !!text && (text === queuedAnswer(item) || !!item.previousAnswers?.includes(text));
}

// Promotion can replace the item, so even the release must read the current one.
function trackQueuedCard(store: CardStore, threadId: string, item: SteerItem) {
  const id = item.answersCard;
  if (!id) return;
  item.releaseCard = (held) => {
    const card = store.row(threadId, id)?.card;
    if (!card) return;
    saveField(() => ownsAnswer(held, card.answered), true).settle(() => {
      let linked: Message | undefined;
      for (const row of store.activePathBack(threadId, { paneNotesDeliveredId: id })) {
        if (row.id === id) break;
        if (row.id !== held.rowId && row.answersCard === id && answersQuestion(row)) linked = row;
      }
      const answered = linked && shownAnswer(linked);
      if (answered !== card.answered) store.patchMessage(threadId, id, { card: { ...card, answered } });
    });
  };
}

function settleQueuedCard(store: Pick<SteerStore, "row" | "patchMessage">, threadId: string, answer: Message, previousAnswers?: string[]) {
  if (!answer.answersCard) return;
  const asked = store.row(threadId, answer.answersCard);
  if (asked?.card && (!asked.card.answered || previousAnswers?.includes(asked.card.answered)) && !asked.card.dismissed) {
    store.patchMessage(threadId, asked.id, { card: { ...asked.card, answered: shownAnswer(answer) } });
  }
}

function isRoomItem(item: QueueItem): item is RoomItem {
  return item.kind === "room";
}

/** Drain every queue whose bot is idle: append the next held 1:1 line
 * (leaf is now the finished turn's last item), then one run for that
 * send. Remaining 1:1 lines stay queued for the next settle so multi-send
 * stays one turn each. Room items do not append — the user line is already
 * on the room thread. `userMessage` is the appended 1:1 line so startTurn
 * does not duplicate it; `excludeIds` is that drained line so
 * transcript-replay adapters do not also see it in the prompt. Entries
 * leave the map BEFORE running so a settle racing another settle can never
 * fire the same item twice. A line that cannot be written goes back and never
 * stops the others: the first such error is thrown once the round is over. */
export function drainSteeredMessages(
  store: SteerStore,
  run: DrainRun,
  hasActiveTurn?: HasActiveTurn,
  laneFree?: HasActiveTurn,
): void {
  const draining = new Set<string>();
  const failures: unknown[] = [];
  const promotingBots = new Set(promoting.values());
  for (const receipt of handoffs.values()) {
    const { botId, taken } = receipt;
    if (!taken || promotingBots.has(botId) || store.bot(botId)?.busy || hasActiveTurn?.(botId)) continue;
    try {
      recordTaken(store, receipt);
    } catch (error) {
      failures.push(error);
      draining.add(botId);
    }
  }
  // deleting only the entry being visited is safe under Map iteration
  for (const [key, entry] of queues) {
    const bot = store.bot(entry.botId);
    if (!bot) {
      // the bot was deleted while messages waited — nothing left to steer
      queues.delete(key);
      saveQueueAfterAppend();
      continue;
    }
    // busy, or startTurn has claimed this bot but has not flipped busy yet
    const busy = bot.busy || hasActiveTurn?.(entry.botId);
    const roomOnly = laneFree && entry.items.every(isRoomItem);
    const owner = roomOnly ? laneKey(entry.botId) : entry.botId;
    if (draining.has(owner) || (roomOnly ? !laneFree(entry.botId) : busy || promotingBots.has(entry.botId))) continue;
    if (!entry.items.every(isRoomItem) && oldFileBlocks(store, entry.threadId)) continue;
    dropSettledCards(store, key, entry);
    if (!entry.items.length) continue;
    const first = entry.items.find((item) => !isRoomItem(item) && !isSendCancelled(item.sendId));
    if (first && !isRoomItem(first) && syncHold.waiting(entry.threadId, first.syncUntil)) continue;
    // committed to draining: the entry leaves the map before anything runs,
    // so a settle racing another settle can never fire the same queue twice
    queues.delete(key);
    draining.add(owner);

    const steerItems = entry.items.filter((item): item is SteerItem => !isRoomItem(item) && !isSendCancelled(item.sendId));
    const roomItems = entry.items.filter(isRoomItem);
    if (steerItems.length) {
      const [item, ...rest] = steerItems;
      if (!item) continue;
      if (rest.length || roomItems.length) {
        // leftover 1:1 lines stay ahead of a same-entry room wait; production
        // keys 1:1 and room separately, so this mix is rare
        queues.set(key, { botId: entry.botId, threadId: entry.threadId, items: [...rest, ...roomItems] });
      }
      // queueId is the pending-chip identity from the 202; append still
      // assigns a fresh transcript id so replay/exclude keep using message.id.
      const ask = waitingRow(store, entry.threadId, item.messageId, item.rowId);
      let appended: Message;
      try {
        appended = (ask && store.patchMessage(entry.threadId, ask.id, { ...queuedWords(item, ask), queueId: item.messageId, quick: undefined, queued: undefined, steered: undefined, turnModel: item.selection })) || store.appendMessage(entry.threadId, {
          role: "user",
          kind: "text",
          text: item.text,
          turnModel: item.selection,
          replyToId: item.replyToId,
          sendId: item.sendId,
          pasted: item.pasted,
          peerPicks: item.peerPicks,
          queueId: item.messageId,
          call: item.call,
          answersCard: item.answersCard,
          actedAt: item.actedAt,
          waited: waits(item),
          sendSeq: item.sendSeq,
          sentAfterId: item.sentAfterId,
        });
      } catch (error) {
        queues.set(key, entry);
        failures.push(error);
        continue;
      }
      settleQueuedCard(store, entry.threadId, appended, item.previousAnswers);
      pendingDrainedSends.set(item.messageId, { botId: entry.botId, threadId: entry.threadId, sendId: item.sendId });
      void (async () => {
        try {
          const excludeIds = [appended.id];
          const send = [entry.botId, entry.threadId, item.prompt, appended, excludeIds] as const;
          if (item.retryAccount) await run(...send, undefined, item.retryAccount);
          else await run(...send);
        } finally {
          pendingDrainedSends.delete(item.messageId);
        }
      })();
      // the run has put the line on the task record by now, so a crash finds it there or here
      saveQueueAfterAppend();
      continue;
    }

    saveQueueAfterAppend();
    const room = roomItems[0];
    if (!room) continue;
    const waiting = roomItems.filter((item) => item !== room);
    if (waiting.length) queues.set(key, { botId: entry.botId, threadId: entry.threadId, items: waiting });
    const roomDrain: RoomDrain = { groupId: room.groupId, hop: room.hop };
    if (room.rootId) roomDrain.rootId = room.rootId;
    if (room.cardContinuation) roomDrain.cardContinuation = room.cardContinuation;
    if (room.onDispatchError) roomDrain.onDispatchError = room.onDispatchError;
    if (room.onStopped) roomDrain.onStopped = room.onStopped;
    if (room.instructionId) roomDrain.instructionId = room.instructionId;
    if (room.askId) roomDrain.askId = room.askId;
    if (room.post) roomDrain.post = room.post;
    if (room.webhook) roomDrain.webhook = true;
    if (room.unshared) roomDrain.unshared = true;
    if (room.chainAsk) roomDrain.chainAsk = room.chainAsk;
    if (room.ready) roomDrain.ready = room.ready;
    if (room.spoken) roomDrain.spoken = room.spoken;
    void run(entry.botId, entry.threadId, "", null, [], roomDrain);
  }
  if (failures.length) throw failures[0];
}

/** The latest enqueue so far; a turn reads it at its claim. */
export function queueMark(): number {
  return queueSeq;
}

/** The place in the queue of a line on its way to a running turn: its own if it already waits, else after every line typed so far. */
export function sendPlace(queueId?: string): number {
  for (const entry of queues.values()) {
    const held = entry.items.find((item): item is SteerItem => !isRoomItem(item) && item.messageId === queueId);
    if (held) return held.seq;
  }
  return queueSeq += 1;
}

export function hasQueuedSendBefore(botId: string, order: number): boolean {
  for (const entry of queues.values()) {
    if (entry.botId !== botId) continue;
    if (entry.items.some((item) => !isRoomItem(item) && item.seq <= order && !isSendCancelled(item.sendId))) return true;
  }
  return false;
}

/** Take post-claim steers for preparation; a steering engine's turn also takes older
 * ones that waited out its busy bot. A promotion includes the lines ahead of it. */
export function takeQueuedSteers(
  botId: string,
  threadId: string,
  since: number,
  steering = false,
  running?: ModelSelection,
  account?: RetryAccount,
): Array<{ id: string; text: string; prompt: string; replyToId?: string; sendId?: string; pasted?: Message["pasted"]; peerPicks?: Message["peerPicks"]; call?: CallTag; answersCard?: string; actedAt?: number; waited?: boolean; sendSeq?: number; sentAfterId?: string | null; rowId?: string }> {
  const key = entryKey(botId, threadId);
  const entry = queues.get(key);
  if (!entry || entry.botId !== botId) return [];
  const steerItems: SteerItem[] = [];
  for (const item of entry.items) {
    if (isRoomItem(item) || isSendCancelled(item.sendId)) continue;
    // Pressure can request a steering fold even on an engine that only interrupts.
    if (item.promoted && item.after) break;
    if (item.retryAccount && (item.retryAccount.id !== account?.id || item.retryAccount.generation !== account.generation)) break;
    if (promoting.has(item.messageId) || changesModel(running, item.selection) || syncHold.waiting(threadId, item.syncUntil)) break;
    steerItems.push(item);
  }
  if (!steerItems.length) return [];
  const through = steering ? steerItems.findLastIndex(item => item.promoted) : -1;
  // the lines before one put behind the reply join, that one stays
  const behind = through < 0 ? steerItems.findIndex(item => item.seq <= since && (!steering || item.after)) : -1;
  if (behind >= 0) steerItems.length = steering ? behind : 0;
  if (steerItems.some((item, index) => index <= through && item.after && !item.selection)) return [];
  const taken = steerItems.filter((item, index) => through < 0 ? !item.after : index <= through);
  const selected = new Set(taken);
  const held = entry.items.filter(item => isRoomItem(item) || (!selected.has(item) && !isSendCancelled(item.sendId)));
  if (held.length) queues.set(key, { botId, threadId, items: held });
  else queues.delete(key);
  return taken
    .map((item) => ({ id: item.messageId, text: item.text, prompt: item.prompt, replyToId: item.replyToId, sendId: item.sendId, pasted: item.pasted, peerPicks: item.peerPicks, call: item.call, answersCard: item.answersCard, actedAt: item.actedAt, waited: waits(item), sendSeq: item.sendSeq, sentAfterId: item.sentAfterId, rowId: item.rowId }));
}

/** Persist this thread's waiting sends as steered user lines and return
 * their prompts in send order, for the turn about to dispatch. */
export function foldQueuedSends(
  store: Omit<SteerStore, "bot"> & Partial<Pick<SteerStore, "bot">>,
  botId: string,
  threadId: string,
  since: number,
  rows?: Message[],
  steering = false,
  account?: RetryAccount,
): string[] {
  const key = entryKey(botId, threadId);
  const entry = queues.get(key);
  const appended = new Set<string>();
  if (entry) dropSettledCards(store, key, entry);
  try {
    const prompts = takeQueuedSteers(botId, threadId, since, steering, store.bot?.(botId)?.modelSelection, account).map((item) => {
      const ask = waitingRow(store, threadId, item.id, item.rowId);
      const row = (ask && store.patchMessage(threadId, ask.id, { ...queuedWords(item, ask), queueId: item.id, quick: undefined, queued: undefined, steered: true })) || store.appendMessage(threadId, {
        role: "user",
        kind: "text",
        text: item.text,
        replyToId: item.replyToId,
        sendId: item.sendId,
        pasted: item.pasted,
        peerPicks: item.peerPicks,
        queueId: item.id,
        steered: true,
        call: item.call,
        answersCard: item.answersCard,
        actedAt: item.actedAt,
        waited: waits(item),
        sendSeq: item.sendSeq,
        sentAfterId: item.sentAfterId,
      });
      rows?.push(row);
      appended.add(item.id);
      const held = item.answersCard && entry?.items.find((held): held is SteerItem => !isRoomItem(held) && held.messageId === item.id);
      settleQueuedCard(store, threadId, row, held ? held.previousAnswers : undefined);
      return item.prompt;
    });
    if (entry) saveQueueAfterAppend();
    return prompts;
  } catch (error) {
    if (entry) {
      const items = entry.items.filter((item) => !appended.has(item.messageId));
      if (items.length) queues.set(key, { ...entry, items });
    }
    throw error;
  }
}

/** Find the receipt for a retry whose message is still waiting to drain. */
export function queuedSteeredMessage(
  botId: string,
  threadId: string,
  sendId: string,
): { id: string; text: string; turnModel?: ModelSelection; answersCard?: string; replyToId?: string; pasted?: Message["pasted"]; peerPicks?: Message["peerPicks"]; reason?: "sync"; actedAt?: number; waited?: boolean; sendSeq?: number; sentAfterId?: string | null } | null {
  const entry = queues.get(entryKey(botId, threadId));
  if (!entry || entry.botId !== botId) return null;
  const item = entry.items.find((candidate): candidate is SteerItem => !isRoomItem(candidate) && candidate.sendId === sendId);
  return item ? {
    id: item.messageId, text: item.text, turnModel: item.selection, answersCard: item.answersCard,
    pasted: item.pasted, peerPicks: item.peerPicks, replyToId: item.replyToId, reason: item.syncUntil !== undefined ? "sync" : undefined,
    actedAt: item.actedAt, waited: waits(item), sendSeq: item.sendSeq, sentAfterId: item.sentAfterId,
  } : null;
}

/** Every thread's waiting sends, as the window that sent them shows them. */
export function waitingSends(): Record<string, Array<{ queueId: string; text: string; pasted?: Message["pasted"]; turnModel?: ModelSelection; answersCard?: string; at?: number; sendId?: string; replyToId?: string; reason?: "sync"; waited?: boolean; sendSeq?: number; sentAfterId?: string | null }>> {
  const waiting: Record<string, Array<SteerItem & { threadId: string }>> = {};
  for (const entry of queues.values()) {
    for (const item of entry.items) {
      if (isRoomItem(item) || isSendCancelled(item.sendId)) continue;
      (waiting[entry.threadId] ??= []).push({ ...item, threadId: entry.threadId });
    }
  }
  return Object.fromEntries(Object.entries(waiting).map(([threadId, items]) => [
    threadId,
    items.sort((a, b) => a.seq - b.seq).map((item) => ({
      queueId: item.messageId,
      text: item.text,
      pasted: item.pasted,
      turnModel: item.selection,
      answersCard: item.answersCard,
      sendId: item.sendId,
      replyToId: item.replyToId,
      ...(item.syncUntil !== undefined ? { reason: "sync" as const } : {}),
      ...(item.actedAt !== undefined ? { at: item.actedAt } : {}),
      ...(waits(item) ? { waited: true } : {}),
      ...(item.sendSeq !== undefined ? { sendSeq: item.sendSeq } : {}),
      ...(item.sentAfterId !== undefined ? { sentAfterId: item.sentAfterId } : {}),
    })),
  ]));
}

/** A retry can interrupt the same step after compaction, never the next FIFO turn. */
export function bindQueuedInterrupt(botId: string, threadId: string, queueId: string, dispatch: number | undefined): boolean {
  const item = queues.get(entryKey(botId, threadId))?.items.find(item => item.messageId === queueId);
  if (!item || isRoomItem(item)) return false;
  if (item.promoted || item.interruptDispatch !== undefined) return dispatch !== undefined && item.interruptDispatch === dispatch;
  item.interruptDispatch = dispatch;
  return true;
}

export type SendPromotion = { interruptDispatch?: number | null; ownTurn: boolean; stale: boolean; retryAccount?: RetryAccount };

/** The chat can show a line before the engine reads it, or the read can beat the write. */
export function beginSteer(botId: string, threadId: string, queueId: string | undefined, line: Partial<SteerItem> & { text: string }) {
  const messageId = queueId ?? newId();
  const item: SteerItem = { messageId, seq: queueSeq, prompt: line.text, ...line, waited: Boolean(line.waited) };
  const receipt: Handoff = { botId, threadId, item, taken: false };
  handoffs.set(messageId, receipt);
  try {
    saveQueuedSends();
  } catch (error) {
    handoffs.delete(messageId);
    throw error;
  }
  const finish = () => {
    if (handoffs.delete(messageId)) saveQueueAfterAppend();
  };
  const leaveQueue = () => {
    const key = entryKey(botId, threadId);
    const entry = queueId && queues.get(key);
    if (!entry) return;
    entry.items = entry.items.filter(held => held.messageId !== queueId);
    if (!entry.items.length) queues.delete(key);
  };
  return {
    messageId,
    saved: () => receipt.message,
    /** An engine that never reports a read has taken the line once it accepts it. */
    accept() {
      if (item.read) receipt.held = true;
      else receipt.taken = true;
      leaveQueue();
    },
    take(store?: Pick<Store, "patchRow">) {
      receipt.taken = true;
      if (item.read) item.read = "confirmed";
      leaveQueue();
      if (!receipt.message) return saveQueueAfterAppend();
      try {
        store?.patchRow(threadId, receipt.message.id, { steerRead: true });
      } catch {
        // The receipt carries the read until the chat can be written.
        return saveQueueAfterAppend();
      }
      finish();
    },
    recorded(message: Message) {
      receipt.message = message;
      item.rowId = message.id;
      if (item.read !== "pending") finish();
    },
    requeue(store: CardStore) {
      if (receipt.taken || !handoffs.delete(messageId)) return false;
      try {
        queueSteeredMessage(botId, threadId, item.text, { ...item, read: undefined }, store);
      } catch (error) {
        handoffs.set(messageId, receipt);
        throw error;
      }
      return true;
    },
    declined() {
      if (!receipt.taken) finish();
    },
  };
}

export function handingOffAsk(threadId: string, id: string) {
  for (const receipt of handoffs.values()) {
    if (receipt.threadId === threadId && receipt.item.rowId === id) return true;
  }
  return false;
}

function lastSend(store: Pick<SteerStore, "findLast" | "messagesFor">, threadId: string, matches: (row: Message) => boolean) {
  return store.findLast ? store.findLast(threadId, matches) : store.messagesFor(threadId).findLast(matches);
}

function restoreUnread(store: CardStore & Pick<Store, "messagesFor"> & Partial<Pick<Store, "findLastOnPath">>, { botId, threadId, item }: Handoff) {
  if (isSendCancelled(item.sendId) || isSendCancelled(item.messageId)) return;
  const row = item.rowId ? store.row(threadId, item.rowId) : lastSend(store, threadId, row => row.queueId === item.messageId);
  const below = new Set<string>();
  if (row) {
    if (row.steerRead || row.stopped || row.takenBack || row.text !== item.text || (row.queueId && row.queueId !== item.messageId)) return;
    if (store.findLastOnPath && !store.findLastOnPath(threadId, message => message.id === row.id || !below.add(message.id))) return;
    item.rowId = row.id;
    store.patchMessage(threadId, row.id, { queueId: item.messageId, steered: undefined, queued: true, ...(row.quick && { quick: { state: "handoff" } }) });
  } else if (item.rowId) return;
  item.read = undefined;
  trackQueuedCard(store, threadId, item);
  // a Send now keeps the number it was typed with, though its row stands below lines typed later
  const above = row && queues.get(entryKey(botId, threadId))?.items.findLast((held): held is SteerItem => !isRoomItem(held) && Boolean(held.rowId && !below.has(held.rowId)));
  if (above) item.seq = Math.max(item.seq, above.seq);
  insertSteer(botId, threadId, item);
}

function restoreHandoff(store: Pick<SteerStore, "messagesFor" | "findLast" | "appendMessage" | "row" | "patchMessage">, { threadId, item, taken, held }: Handoff) {
  const reached = taken ? { steered: true, steerRead: true } as const : held ? { steered: true } as const : { stopped: true } as const;
  const { sendId, text, pasted, peerPicks, replyToId, call, answersCard, actedAt, sendSeq, sentAfterId } = item;
  if (item.rowId) {
    const ask = store.row(threadId, item.rowId);
    if (taken && ask?.steered) return store.patchMessage(threadId, ask.id, { steerRead: true }) ?? undefined;
    if (ask?.quick?.state !== "asked") return ask ?? undefined;
    return store.patchMessage(threadId, ask.id, { quick: { state: "handoff" }, ...reached }) ?? undefined;
  }
  // An older branch can have the same sendId. Only this handoff's row settles it.
  const existing = lastSend(store, threadId, row => row.queueId === item.messageId && row.sendId === sendId && !row.queued);
  return existing ?? store.appendMessage(threadId, {
    role: "user", kind: "text", text, sendId, queueId: item.messageId, pasted, peerPicks, replyToId, call, answersCard, actedAt, sendSeq, sentAfterId,
    waited: waits(item), ...reached,
  });
}

function recordTaken(store: SteerStore, receipt: Handoff) {
  receipt.message = restoreHandoff(store, receipt);
  if (receipt.taken) handoffs.delete(receipt.item.messageId);
  else receipt.item.rowId = receipt.message?.id;
  saveQueueAfterAppend();
  return receipt.message;
}

export function takenSteer(store: SteerStore, botId: string, threadId: string, sendId: string) {
  for (const receipt of handoffs.values()) {
    if (!(receipt.taken || (receipt.held && !receipt.message)) || receipt.botId !== botId || receipt.threadId !== threadId || receipt.item.sendId !== sendId) continue;
    return recordTaken(store, receipt);
  }
}

/** Keep the durable hold out of drains until the ordinary send path settles. */
export async function withQueuedSend<T extends { ok: true; queued?: boolean }>(
  botId: string,
  threadId: string,
  queueId: string | undefined,
  sendId: string | undefined,
  send: (selection?: ModelSelection, earlier?: boolean, promotion?: SendPromotion) => Promise<T>,
  selectedModel?: ModelSelection,
): Promise<T> {
  const key = entryKey(botId, threadId);
  const items = queues.get(key)?.items;
  const item = items?.find((item): item is SteerItem => !isRoomItem(item) && item.messageId === queueId && item.sendId === sendId);
  if (!item) return send();
  promoting.set(item.messageId, botId);
  try {
    const selection = item.selection ?? selectedModel;
    const earlier = items?.some(other => !isRoomItem(other) && other.seq < item.seq && !isSendCancelled(other.sendId));
    const promotion: SendPromotion = { retryAccount: item.retryAccount, interruptDispatch: item.interruptDispatch, ownTurn: Boolean(item.promoted && item.after), stale: false };
    const result = await send(selection, earlier, promotion);
    if (promotion.stale) {
      item.interruptDispatch = null;
      return result;
    }
    const entry = queues.get(key);
    if (entry?.items.includes(item)) {
      const items = result.queued
        ? entry.items.map((held) => held === item ? { ...item, selection, retryAccount: promotion.retryAccount, after: promotion.ownTurn, syncUntil: undefined, promoted: true, waited: true } : held)
        : entry.items.filter((held) => held !== item);
      if (items.length) queues.set(key, { ...entry, items });
      else queues.delete(key);
      if (result.queued) {
        try {
          saveQueuedSends();
        } catch (error) {
          queues.set(key, entry);
          throw error;
        }
      } else saveQueueAfterAppend();
    }
    if (item.syncUntil !== undefined) syncHold.release(threadId);
    return result;
  } finally {
    promoting.delete(item.messageId);
  }
}

/** Keeps a bot's waiting sends in line until the returned call. */
export function holdQueuedSends(botId: string): () => void {
  const hold = newId();
  promoting.set(hold, botId);
  return () => { promoting.delete(hold); };
}

// A reaction from another PC can bring the older row back before delivery.
function queuedWords(item: Pick<SteerItem, "text" | "pasted" | "peerPicks">, row: Message) {
  return { text: item.text, pasted: item.pasted ?? keptPasted(row, item.text), peerPicks: item.peerPicks ?? row.peerPicks };
}

function queuedEdits(store: Pick<SteerStore, "row">, threadId: string, item: SteerItem, row?: Message) {
  const edits: Message[] = [];
  if (row && (row.text !== item.text || (item.pasted && JSON.stringify(row.pasted) !== JSON.stringify(item.pasted)) ||
      (item.peerPicks && JSON.stringify(row.peerPicks) !== JSON.stringify(item.peerPicks)))) {
    edits.push({ ...row, ...queuedWords(item, row) });
  }
  if (item.answersCard && item.previousAnswers) {
    const asked = store.row(threadId, item.answersCard);
    const answered = queuedAnswer(item);
    const card = asked?.card;
    if (card && card.answered !== answered) {
      saveField(() => ownsAnswer(item, card.answered), true).settle(() => {
        edits.push({ ...asked, card: { ...card, answered } });
      });
    }
  }
  return edits;
}

/** New words for a waiting send, which keeps its place in line; false once it has left the line. */
export function rewordQueuedSend(store: Pick<Store, "row" | "patchMessage" | "patchTogether">, botId: string, threadId: string, queueId: string, text: string, added: Message["pasted"], prompt: (item: Pick<SteerItem, "replyToId" | "answersCard">) => string): boolean {
  const item = queues.get(entryKey(botId, threadId))?.items.find((held): held is SteerItem => !isRoomItem(held) && held.messageId === queueId);
  if (!item || promoting.has(queueId) || isSendCancelled(item.sendId)) return false;
  const row = waitingRow(store, threadId, queueId, item.rowId);
  const before = { text: item.text, prompt: item.prompt, pasted: item.pasted, peerPicks: item.peerPicks, previousAnswers: item.previousAnswers };
  const old = item.answersCard && queuedAnswer(item);
  const previousAnswers = old ? [...new Set([...(item.previousAnswers ?? []), old])] : undefined;
  const peerPicks = item.peerPicks && moveMentionPicks(item.peerPicks, item.text, text, []);
  Object.assign(item, { text, prompt: prompt(item), pasted: keptPasted(item.pasted ? item : row ?? item, text, added), peerPicks, previousAnswers });
  let saved = false;
  try {
    saveQueuedSends();
    saved = true;
    const edits = queuedEdits(store, threadId, item, row);
    if (edits.length > 1) store.patchTogether(threadId, edits);
    else if (edits[0]) store.patchMessage(threadId, edits[0].id, edits[0]);
  } catch (error) {
    Object.assign(item, before);
    if (saved) saveQueuedSends();
    throw error;
  }
  return true;
}

/** Whether any of this bot's sends or room turns still wait to drain. */
export function hasQueuedSends(botId: string, scope: "all" | "private" = "all"): boolean {
  for (const entry of queues.values()) {
    if (entry.botId !== botId) continue;
    if (entry.items.some((item) => isRoomItem(item) ? scope === "all" : !isSendCancelled(item.sendId))) return true;
  }
  return false;
}

export function hasQueuedPrivateSends(botId: string): boolean {
  return hasQueuedSends(botId, "private");
}

/** Drop one waiting send owned by this bot so it never drains. Matches the
 * queue message id or the client sendId. A sendId that is not queued yet is
 * remembered so a late POST cannot start it. Returns `running` when that
 * send already left the queue and is in startTurn. */
export function cancelSteeredMessage(botId: string, messageId: string, store?: SteerStore, stopped = false): CancelSteerResult {
  const running = runningSendIds.get(botId);
  if (running?.sendId === messageId || running?.queueId === messageId) {
    return { cancelled: false, running: true };
  }
  for (const receipt of handoffs.values()) {
    const { item } = receipt;
    if (receipt.botId !== botId || (item.sendId !== messageId && item.messageId !== messageId)) continue;
    if (receipt.taken || promoting.has(item.messageId)) return { cancelled: false, running: true };
    if (!receipt.message && !receipt.held) continue;
    const send = returnedSend(receipt.threadId, item, store, stopped);
    handoffs.delete(item.messageId);
    if (item.sendId) rememberCancelledSend(item.sendId);
    rememberCancelledSend(item.messageId);
    saveCancellation([item.messageId]);
    return send ? { cancelled: true, send } : { cancelled: true };
  }
  for (const [key, entry] of queues) {
    if (entry.botId !== botId) continue;
    if (entry.items.some((item) => promoting.has(item.messageId) &&
      (item.messageId === messageId || (!isRoomItem(item) && item.sendId === messageId)))) {
      return { cancelled: false, running: true };
    }
    const items = entry.items.filter(
      (item) => item.messageId !== messageId && (isRoomItem(item) || item.sendId !== messageId),
    );
    if (items.length === entry.items.length) continue;
    const removed = entry.items.find(
      (item) => item.messageId === messageId || (!isRoomItem(item) && item.sendId === messageId),
    );
    const send = removed && !isRoomItem(removed) && returnedSend(entry.threadId, removed, store, stopped);
    if (removed && !isRoomItem(removed) && removed.sendId) rememberCancelledSend(removed.sendId);
    rememberCancelledSend(messageId);
    if (items.length === 0) queues.delete(key);
    else queues.set(key, { botId: entry.botId, threadId: entry.threadId, items });
    saveCancellation([messageId]);
    return send ? { cancelled: true, send } : { cancelled: true };
  }
  for (const entry of queues.values()) {
    if (entry.botId === botId) continue;
    if (entry.items.some((item) => item.messageId === messageId || (!isRoomItem(item) && item.sendId === messageId))) {
      return { cancelled: false, running: false };
    }
  }
  if (SEND_ID_SHAPE.test(messageId)) {
    markSendCancelled(messageId);
    return { cancelled: true };
  }
  return { cancelled: false, running: false };
}

export interface ReturnedSend {
  threadId: string;
  queueId: string;
  sendId?: string;
  text: string;
  replyToId?: string;
  pasted?: Message["pasted"];
  peerPicks?: Message["peerPicks"];
  answersCard?: string;
}

/** An edit returns obsolete answers and restores later questions in one queue write. */
export function editQueuedSends(store: SteerStore & CardStore, botId: string, threadId: string, source: string | undefined, answers: Set<string>, again: { row: Message; prompt: string }[], onRollback: (undo: () => void) => void): ReturnedSend[] {
  const key = entryKey(botId, threadId);
  const previous = queues.get(key);
  const entry = entryFor(botId, threadId);
  const removed: SteerItem[] = [];
  const items = entry.items.filter(item => {
    if (isRoomItem(item) || promoting.has(item.messageId) || (source !== item.messageId && !answers.has(item.messageId))) return true;
    removed.push(item);
    return false;
  });
  const restored: SteerItem[] = [];
  for (const { row, prompt } of again) {
    const { text = "", sendId, pasted, peerPicks, call, replyToId, answersCard, turnModel, actedAt, sendSeq, sentAfterId } = row;
    if (isSendCancelled(sendId)) continue;
    restored.push({ messageId: newId(), text, seq: 0, waited: true, prompt, selection: turnModel, sendId, pasted, peerPicks, call, replyToId, answersCard, actedAt, sendSeq, sentAfterId });
  }
  if (!removed.length && !restored.length) return [];
  const later = items.findIndex(item => !isRoomItem(item) && item.seq > 0);
  items.splice(later < 0 ? items.length : later, 0, ...restored);
  const withdrawn = removed.flatMap(item => item.sendId ? [item.sendId, item.messageId] : [item.messageId]).filter(id => !isSendCancelled(id));
  if (items.length) queues.set(key, { ...entry, items });
  else queues.delete(key);
  for (const id of withdrawn) rememberCancelledSend(id);
  const restore = () => {
    if (previous) queues.set(key, previous);
    else queues.delete(key);
    for (const id of withdrawn) cancelledSendIds.delete(id);
  };
  try {
    saveQueuedSends();
  } catch (error) {
    restore();
    throw error;
  }
  onRollback(() => {
    restore();
    saveQueuedSends();
  });
  for (const item of restored) trackQueuedCard(store, threadId, item);
  return removed.flatMap(item => {
    const send = returnedSend(threadId, item, store, false);
    return send && item.messageId !== source ? [send] : [];
  });
}

function returnedSend(threadId: string, item: SteerItem, store: SteerStore | undefined, stopped: boolean): ReturnedSend | undefined {
  item.releaseCard?.(item);
  const row = store && (item.read === "pending" && item.rowId ? store.row(threadId, item.rowId) : waitingRow(store, threadId, item.messageId, item.rowId));
  if (row && store.patchMessage(threadId, row.id, { quick: undefined, queued: undefined, stopped: true, ...(stopped ? {} : { steered: undefined, takenBack: true }) })) return;
  return { threadId, queueId: item.messageId, sendId: item.sendId, text: item.text, replyToId: item.replyToId, pasted: item.pasted, peerPicks: item.peerPicks, answersCard: item.answersCard };
}

/** Drop every waiting 1:1 send of a bot the user stopped, oldest first. A dropped line stays in its chat instead of coming back. */
export function cancelQueuedSends(botId: string, threadId?: string, store?: SteerStore, failed?: (error: unknown) => void): ReturnedSend[] {
  const returned: Array<SteerItem & { threadId: string }> = [];
  const cancelled: string[] = [];
  unread = unread.filter(entry => {
    if ((entry.offeredTo ?? entry.botId) !== botId || (threadId && entry.threadId !== threadId)) return true;
    for (const item of entry.items) {
      if (!isSendCancelled(item.sendId)) returned.push({ ...item, threadId: entry.threadId });
      if (item.sendId) rememberCancelledSend(item.sendId);
      rememberCancelledSend(item.messageId);
      cancelled.push(item.messageId);
    }
    return false;
  });
  for (const [queueId, pending] of pendingDrainedSends) {
    if (pending.botId !== botId || (threadId && pending.threadId !== threadId)) continue;
    if (pending.sendId) rememberCancelledSend(pending.sendId);
    rememberCancelledSend(queueId);
    cancelled.push(queueId);
  }
  for (const [key, entry] of queues) {
    if (entry.botId !== botId || (threadId && entry.threadId !== threadId)) continue;
    const items = entry.items.filter((item) => {
      if (isRoomItem(item)) return true;
      if (store && promoting.has(item.messageId)) {
        if (lastSend(store, entry.threadId, row => row.role === "user" && !row.queued && row.quick?.state !== "handoff" &&
          (row.queueId === item.messageId || Boolean(item.sendId && row.sendId === item.sendId)))) {
          cancelled.push(item.messageId);
          return false;
        }
      }
      if (!isSendCancelled(item.sendId)) returned.push({ ...item, threadId: entry.threadId });
      cancelled.push(item.messageId);
      if (item.sendId) rememberCancelledSend(item.sendId);
      rememberCancelledSend(item.messageId);
      return false;
    });
    if (items.length === entry.items.length) continue;
    if (items.length === 0) queues.delete(key);
    else queues.set(key, { botId: entry.botId, threadId: entry.threadId, items });
  }
  for (const [id, receipt] of handoffs) {
    if (receipt.taken || receipt.botId !== botId || (threadId && receipt.threadId !== threadId)) continue;
    handoffs.delete(id);
    const { item } = receipt;
    if ((!item.rowId || receipt.message) && !isSendCancelled(item.sendId) && !isSendCancelled(id)) returned.push({ ...item, threadId: receipt.threadId });
    if (item.sendId) rememberCancelledSend(item.sendId);
    rememberCancelledSend(id);
    cancelled.push(id);
  }
  if (cancelled.length || unsavedStop) {
    try {
      saveCancellation(cancelled);
    } catch (error) {
      if (!failed) throw error;
      failed(error);
    }
  }
  return returned
    .sort((a, b) => a.seq - b.seq)
    .flatMap((item) => returnedSend(item.threadId, item, store, true) ?? []);
}

/** Drop room participations for one stopped group task. */
export function cancelQueuedRoomParticipations(groupId: string, threadId: string, keep?: (askId: string) => boolean): number {
  let cancelled = 0;
  const notices = new Set<(reason: string) => void>();
  for (const [key, entry] of queues) {
    const items = entry.items.filter((item) => {
      if (!isRoomItem(item) || item.groupId !== groupId || entry.threadId !== threadId) return true;
      const askId = item.askId ?? (typeof item.chainAsk === "string" ? item.chainAsk : item.chainAsk?.askId);
      const remove = !(askId && keep?.(askId));
      if (remove) {
        cancelled += 1;
        if (item.hop && item.onDispatchError) notices.add(item.onDispatchError);
        if (item.onStopped) notices.add(item.onStopped);
      }
      return !remove;
    });
    if (items.length === entry.items.length) continue;
    if (items.length === 0) queues.delete(key);
    else queues.set(key, { botId: entry.botId, threadId: entry.threadId, items });
  }
  for (const notice of notices) {
    try { notice("the group was stopped"); }
    catch (error) { console.warn("Could not report stopped handoff", error); }
  }
  return cancelled;
}

export function cancelQueuedAsk(askId: string): void {
  for (const [key, entry] of queues) {
    const items = entry.items.filter((item) => !(isRoomItem(item) && item.askId === askId));
    if (items.length === entry.items.length) continue;
    if (items.length) queues.set(key, { botId: entry.botId, threadId: entry.threadId, items });
    else queues.delete(key);
  }
}

/** Test helper: drop in-memory queues and cancel/running bookkeeping. */
export function _resetSteerQueue(): void {
  syncHold.reset();
  queues.clear();
  handoffs.clear();
  unread = [];
  promoting.clear();
  cancelledSendIds.clear();
  unsavedStop = false;
  unreadStops = false;
  runningSendIds.clear();
  pendingDrainedSends.clear();
}

/** After a drained start fails, try the next queued send only if this
 * bot is still idle. A busy bot — or one whose startTurn claim is still
 * held — waits for turn.completed. Provider rejection re-drains on
 * purpose: that item is already off the queue, so walking the rest
 * writes an error chip per line instead of stalling later user words. */
export function continueQueuedDrainIfIdle(
  store: Pick<SteerStore, "bot">,
  botId: string,
  drain: () => void,
  hasActiveTurn?: HasActiveTurn,
): void {
  if (store.bot(botId)?.busy || hasActiveTurn?.(botId)) return;
  drain();
}

/** Test helper: how many messages remain queued for a thread. */
export function _queuedCount(threadId: string): number {
  let count = 0;
  for (const entry of queues.values()) {
    if (entry.threadId === threadId) count += entry.items.length;
  }
  return count;
}
