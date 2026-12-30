// Durable peer handoffs and their turn-scoped queues.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { peerMessagePrompt } from "./chief-of-staff.ts";
import type { CallerSnapshot } from "./comms-root.ts";
import { droppedLine, findDelegationReceipt, loadDelegationReceipts, orphanEnd, orphans, recordDelegationReceipt, receiptSnapshot, resetDelegationReceipts, stillQueued, toldReceipts } from "./delegation-ledger.ts";
import { terminalMailState, type MailDestination, type MailState } from "./mail-types.ts";
import { publishPeerReply, replyDestinations, wakeForPeerReply } from "./peer-reply-publication.ts";
import { turnRegistry } from "./turn-registry.ts";
import {
  commLink,
  getOrCreateChannel,
  mirrorActivity,
  mirrorExchange,
  mirrorReply,
  patchDelegationChip,
  settleDelegationChip,
  trackDelegationChip,
  type CommsBus,
} from "./comms-visibility.ts";
import { DATA_DIR } from "./config.ts";
import { newId } from "./contracts.ts";
import { cancelPeerApprovalsForThread, requestPeerApproval, type ApprovalBus } from "./peer-approval.ts";
import { peerReplyText } from "./peer-user-reply.ts";
import { redactSecretsInText } from "./redact.ts";
import type { ForumPeerScope } from "./rooms/guards.ts";
import { hasQueuedPrivateSends, isSendCancelled, queuedSteeredMessage } from "./steer-queue.ts";
import { agentRoster, type BotRecord, type GroupRecord, type Message } from "./store.ts";

export interface DelegationItem {
  toBotId: string;
  message: string;
  reason?: string;
  /** The source depth; the peer runs at depth + 1 and cannot delegate again. */
  depth: number;
  root?: string;
  /** The turn that asked could search the owner's chats, so the job's turn can too. */
  ownerChats?: boolean;
  /** Forum privacy scope captured when the caller queued this request. */
  forumScope?: ForumPeerScope;
}

interface PendingDelegationItem extends DelegationItem {
  kind?: "ask" | "delegation";
  attended?: boolean;
  /** The queueing turn carried a webhook's outside text. */
  webhook?: boolean;
  turnId?: string;
  seq?: number;
  /** The bot that queued this item. Required for shared room threads. */
  fromBotId?: string;
  /** Stable acknowledgement key for crash-safe removal from the queue —
   * and the task id the delegating bot uses with check/wait_delegation. */
  id: string;
  /** Busy settles observed; waiting has no retry cap. */
  attempts: number;
  /** The user allowed this handoff. */
  approved?: boolean;
}

type DelegationOutcome = "done" | "failed" | "denied" | "busy_gave_up" | "dropped" | "error" | "queued" | "running";

export interface DelegationReceipt {
  webhook?: true;
  id: string;
  sourceThreadId: string;
  toBotId: string;
  toBotName: string;
  status: DelegationOutcome;
  /** the peer's reply on success; the failure name otherwise (bounded) */
  result?: string;
  finishedAt: number;
  kind?: "ask" | "delegation";
  deliver?: "queued" | "now";
  state?: MailState;
  source?: { botId: string; threadId: string; turnId: string; turnLineId?: string };
  target?: { botId: string; threadId?: string; turnId?: string };
  seq?: number;
  publish?: MailDestination[];
  root?: string;
  fallback?: string;
  /** Failed for a spent plan: until then its reset can still finish the job. `said` is what it wrote before. */
  late?: { until: number; said?: string };
}

export { findDelegationReceipt, recordDelegationReceipt } from "./delegation-ledger.ts";

export type QueueResult = "ok" | "no_target" | "self" | "too_deep";

interface PendingDelegationSnapshot {
  sourceThreadId: string;
  sourceBotId?: string;
  toBotId: string;
  reason?: string;
}

/** What queueDelegation hands back: the verdict, and on success the task id
 * the delegating bot can later read back with check/wait_delegation. */
export interface QueuedDelegation {
  result: QueueResult;
  id?: string;
}

const pendingDelegations = new Map<string, PendingDelegationItem[]>();
const dispatchingTargets = new Set<string>();
const approvingItems = new Set<string>();
let readySeq = 0;
const DELEGATIONS_FILE = join(DATA_DIR, "delegations.json");
const persistedFromBotId = z.string().min(1).optional().catch(undefined);
/** Dispatched handoffs by id, so a taken-over turn can queue the same one again. */
const afterSend = new WeakMap<PendingDelegationItem, string>();

const ID_PREFIX_MIN = 8;

/** The exact id, else every id starting with an 8+ character prefix; null when too short to be one. */
function idMatches(input: string, ids: string[]): string[] | null {
  if (ids.includes(input)) return [input];
  if (input.length < ID_PREFIX_MIN) return null;
  return ids.filter((id) => id.startsWith(input));
}

export type BotIdMatch = { bot: BotRecord } | { status: 404 | 409; error: string };

/** A full id reaches any bot; a prefix only matches the bots list_bots shows the caller. */
export function resolveBotId(input: string, bots: BotRecord[], self: BotRecord): BotIdMatch {
  const exact = bots.find((bot) => bot.id === input);
  if (exact) return { bot: exact };
  const roster = agentRoster(bots, self);
  const ids = idMatches(input, roster.map((bot) => bot.id)) ?? [];
  const matches = roster.filter((bot) => ids.includes(bot.id));
  if (matches.length > 1) return { status: 409, error: `that bot id prefix matches ${matches.map((bot) => `@${bot.name}`).join(", ")}; use the full id from list_bots` };
  return matches[0] ? { bot: matches[0] } : { status: 404, error: "unknown bot id; use the full id from list_bots" };
}

export type DelegationIdMatch = { id: string } | { error: "too_short" | "ambiguous" };

/** Full ids pass through; a prefix only matches the caller's own thread, so it never reaches another bot's task. */
export function resolveDelegationId(input: string, sourceThreadId: string, runningIds: Iterable<string> = []): DelegationIdMatch {
  const own = new Set<string>([
    ...receiptSnapshot().filter((receipt) => receipt.sourceThreadId === sourceThreadId).map((receipt) => receipt.id),
    ...(pendingDelegations.get(sourceThreadId) ?? []).map((item) => item.id),
    ...runningIds,
  ]);
  const matches = idMatches(input, [...own]);
  if (!matches) return { error: "too_short" };
  if (matches.length > 1) return { error: "ambiguous" };
  return { id: matches[0] ?? input };
}

/** A still-queued task's routing info, or null once it dispatched/settled. */
export function pendingDelegationInfo(id: string): { sourceThreadId: string; toBotId: string; attempts: number } | null {
  for (const [sourceThreadId, items] of pendingDelegations) {
    const item = items.find((candidate) => candidate.id === id);
    if (item) return { sourceThreadId, toBotId: item.toBotId, attempts: item.attempts };
  }
  return null;
}

/** Queued by the asking bot's running turn: it sends only when that turn ends,
 * so a wait inside the same turn could never see it run. */
function queuedThisTurn(id: string, fromBotId: string): boolean {
  for (const items of pendingDelegations.values()) {
    const item = items.find((candidate) => candidate.id === id);
    if (item) return findDelegationReceipt(id)?.state === "held" && item.fromBotId === fromBotId;
  }
  return false;
}

export interface DelegationPollResult {
  code: 200 | 403 | 404;
  body: { error: string } | { status: string; toBotName: string; result?: string; sameTurn?: true };
}

const peerWaits = new Map<symbol, string>();

export function waitForAnswer<T>(taskId: string, answer: Promise<T>): Promise<T> {
  const wait = Symbol();
  peerWaits.set(wait, taskId);
  return answer.finally(() => peerWaits.delete(wait));
}

export function answeringAskFrom(askerId: string, reply: CallerSnapshot): boolean {
  for (const id of peerWaits.values()) {
    const receipt = findDelegationReceipt(id);
    if (receipt?.kind !== "ask" || receipt.state !== "running") continue;
    const { source, target } = receipt;
    if (target?.botId === reply.botId && target.threadId === reply.threadId && target.turnId === reply.turnId &&
      source?.botId === askerId && turnRegistry.get(source.turnId)?.botId === askerId) return true;
  }
  return false;
}

export function pollDelegation(...args: Parameters<typeof pollTask>) {
  const answer = pollTask(...args);
  return args[3] > 0 ? waitForAnswer(args[0], answer) : answer;
}

/** check/wait_delegation's read: a bounded long-poll, so the delegating bot parks
 * one cheap request instead of burning a model inference per status check. */
async function pollTask(
  taskId: string,
  fromBotId: string,
  fromThreadId: string,
  waitMs: number,
  running: (taskId: string) => DelegatedTurn | undefined,
  botName: (botId: string) => string,
): Promise<DelegationPollResult> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const receipt = toldReceipts().find((row) => row.id === taskId);
    if (receipt && (!receipt.state || terminalMailState(receipt.state))) {
      if (receipt.sourceThreadId !== fromThreadId) return { code: 403, body: { error: "that task belongs to a different conversation" } };
      return { code: 200, body: { status: receipt.status, toBotName: receipt.toBotName, result: receipt.result ?? "" } };
    }
    const stillQueued = pendingDelegationInfo(taskId);
    const watched = running(taskId);
    const owner = stillQueued?.sourceThreadId ?? watched?.sourceThreadId ?? receipt?.sourceThreadId;
    if (!owner) return { code: 404, body: { error: "unknown task id - delegation receipts are kept for about 48 hours" } };
    if (owner !== fromThreadId) return { code: 403, body: { error: "that task belongs to a different conversation" } };
    const toBotName = botName(stillQueued?.toBotId ?? watched?.toBotId ?? "");
    if (stillQueued && queuedThisTurn(taskId, fromBotId)) return { code: 200, body: { status: "queued", toBotName, sameTurn: true } };
    if (Date.now() >= deadline) return { code: 200, body: { status: watched || receipt?.state === "running" || receipt?.state === "dispatching" ? "running" : "queued", toBotName } };
    await new Promise((wake) => setTimeout(wake, 500));
  }
}

export function drainWaitingOn(bus: CommsBus, approvalBus: ApprovalBus, runTarget: Parameters<typeof drainDelegations>[3]): void {
  pumpReady(bus, approvalBus, runTarget);
}

let savedPending: string | undefined;

function savePending(failed?: (error: unknown) => void): void {
  const text = JSON.stringify(Object.fromEntries(pendingDelegations), null, 2);
  if (text === savedPending) return;
  try {
    writeFileAtomic(DELEGATIONS_FILE, text, { mode: 0o600 });
    savedPending = text;
  } catch (error) {
    if (failed) failed(error);
    else console.error("delegations: could not persist queue", error);
  }
}

/** Load what a previous process left queued. Missing or corrupt → empty. */
export function _loadPending(): void {
  pendingDelegations.clear();
  orphans.clear();
  dispatchingTargets.clear();
  approvingItems.clear();
  savedPending = undefined;
  try {
    const text = readFileSync(DELEGATIONS_FILE, "utf8");
    const raw = JSON.parse(text) as Record<string, unknown>;
    savedPending = text;
    for (const [threadId, list] of Object.entries(raw)) {
      if (!Array.isArray(list)) continue;
      const items = list.flatMap((value): PendingDelegationItem[] => {
        if (!value || typeof value !== "object") return [];
        const item = value as Partial<PendingDelegationItem>;
        if (
          typeof item.toBotId !== "string" ||
          typeof item.message !== "string" ||
          !Number.isFinite(item.depth)
        ) return [];
        const loaded: PendingDelegationItem = {
          id: typeof item.id === "string" && item.id ? item.id : newId(),
          toBotId: item.toBotId,
          message: item.message,
          depth: Math.max(0, Math.trunc(item.depth!)),
          attempts: Number.isFinite(item.attempts) ? Math.max(0, Math.trunc(item.attempts!)) : 0,
        };
        const fromBotId = persistedFromBotId.parse(item.fromBotId);
        if (fromBotId) loaded.fromBotId = fromBotId;
        if (typeof item.reason === "string") loaded.reason = item.reason;
        if (typeof item.root === "string") loaded.root = item.root;
        if (item.ownerChats === true) loaded.ownerChats = true;
        if (item.forumScope === "private" || item.forumScope === "room" || item.forumScope === "guest" || item.forumScope === "closed") loaded.forumScope = item.forumScope;
        loaded.attended = item.attended === true;
        // older builds wrote no webhook flag: fail closed so unknown origins keep the guard
        loaded.webhook = item.webhook !== false;
        if (typeof item.turnId === "string") loaded.turnId = item.turnId;
        if (typeof item.seq === "number" && Number.isFinite(item.seq)) loaded.seq = item.seq;
        if (item.kind === "ask" || item.kind === "delegation") loaded.kind = item.kind;
        if (item.approved === true) loaded.approved = true;
        return [loaded];
      });
      if (items.length) pendingDelegations.set(threadId, items);
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") savedPending = "{}";
  }
  loadDelegationReceipts();
  readySeq = Math.max(0, ...receiptSnapshot().map((row) => row.seq ?? 0));

}

/** Source threads with something queued — what a boot drain iterates. */
export function pendingThreads(): string[] {
  return [...pendingDelegations.keys()];
}

export function pendingDelegationSnapshot(): PendingDelegationSnapshot[] {
  return [...pendingDelegations.entries()].flatMap(([sourceThreadId, items]) =>
    items.map((item) => {
      const snapshot: PendingDelegationSnapshot = { sourceThreadId, toBotId: item.toBotId };
      if (item.fromBotId) snapshot.sourceBotId = item.fromBotId;
      if (item.reason) snapshot.reason = item.reason;
      return snapshot;
    }),
  );
}

function appendDelegationActivity(
  bus: CommsBus,
  sourceThreadId: string,
  tool: NonNullable<Message["tool"]>,
  from?: BotRecord | null,
  taskId?: string,
  channel?: GroupRecord,
  text?: string,
): Message {
  const activity: Omit<Message, "id" | "at"> = { role: "bot", kind: "activity", tool };
  if (text) activity.text = text;
  const receipt = taskId ? findDelegationReceipt(taskId) : undefined;
  if (receipt) activity.comm = { groupId: channel?.id ?? "", withBotId: receipt.toBotId, withName: receipt.toBotName, withColor: "", taskId, mailKey: `${taskId}:status:${sourceThreadId}`, state: receipt.state, deliver: receipt.deliver, ...(receipt.kind === "ask" && { asked: true }) };
  if (from && sourceThreadId !== from.threadId) {
    activity.from = { botId: from.id, name: from.name, color: from.color };
  }
  return bus.store.appendMessage(sourceThreadId, activity);
}

/** Validate and enqueue a delegation. Pushes a "Queued for @B" chip to the
 * source thread; later states rewrite that same chip. */
export function queueDelegation(
  bus: CommsBus,
  from: BotRecord,
  item: DelegationItem,
  maxDepth: number,
  sourceThreadId = from.threadId,
  options: { kind?: "ask" | "delegation"; ready?: boolean; approved?: boolean; turnId?: string; turnLineId?: string; id?: string; webhook?: boolean } = {},
): QueuedDelegation {
  if (item.toBotId === from.id) return { result: "self" };
  if (item.depth >= maxDepth) return { result: "too_deep" };
  const target = bus.store.bot(item.toBotId);
  if (!target) return { result: "no_target" };
  const list = pendingDelegations.get(sourceThreadId) ?? [];
  const id = options.id ?? newId();
  // The handoff prompt and its label are bot-authored and outlive the turn on
  // disk — scrub them the way the transcript copy of the same strings is.
  const source = turnRegistry.current(sourceThreadId, from.id);
  const turnId = options.turnId ?? source?.turnId;
  const queued: PendingDelegationItem = {
    ...item,
    message: redactSecretsInText(item.message),
    id,
    fromBotId: from.id,
    turnId,
    attended: source?.attended === true && source.turnId === turnId,
    webhook: options.webhook === true,
    kind: options.kind ?? "delegation",
    approved: options.approved,
    attempts: 0,
  };
  if (queued.reason !== undefined) queued.reason = redactSecretsInText(queued.reason);
  acceptPeerTask(from, target, sourceThreadId, queued.kind!, "held", id, queued.root, { turnId: queued.turnId, turnLineId: options.turnLineId, webhook: queued.webhook });
  if (options.ready) readyItem(queued);
  list.push(queued);
  pendingDelegations.set(sourceThreadId, list);
  savePending();
  const label = `Queued for @${target.name}, sends when this reply ends${item.reason ? `: ${item.reason}` : ""}`;
  // the pair room is made only once the handoff sends (an approval may deny it), so link one that already exists
  const channel = bus.store.dmGroup(from.id, target.id);
  const body = channel?.threadId === sourceThreadId ? undefined : queued.message;
  trackDelegationChip(id, sourceThreadId, appendDelegationActivity(bus, sourceThreadId, { name: label }, from, id, channel, body).id);
  return { result: "ok", id };
}

export function holdDelegationsForSend(botId: string, threadId: string, sendId: string): void {
  const turn = turnRegistry.current(threadId, botId);
  if (!turn) return;
  for (const item of pendingDelegations.get(threadId) ?? []) {
    if (item.turnId === turn.turnId) afterSend.set(item, sendId);
  }
}

function waitingForSend(item: PendingDelegationItem): boolean {
  const sendId = afterSend.get(item);
  return !!sendId && !isSendCancelled(sendId);
}

export function drainDelegations(
  bus: CommsBus,
  approvalBus: ApprovalBus,
  threadId: string,
  runTarget: (
    toBotId: string,
    message: string,
    commsDepth: number,
    sourceThreadId: string,
    channel: GroupRecord | undefined,
    taskId: string,
    sourceBotId: string,
    transcriptText?: string,
    root?: string,
    ownerChats?: boolean,
    attended?: boolean,
    forumScope?: ForumPeerScope,
    webhook?: boolean,
  ) => void | Promise<void>,
  sourceBotId?: string,
  waitingOn?: string,
  moving?: ReadonlyMap<string, string>,
): void {
  for (const item of pendingDelegations.get(threadId) ?? []) {
    if (sourceBotId && item.fromBotId !== sourceBotId) continue;
    if (item.turnId && moving?.has(item.turnId)) continue;
    if (!waitingOn && !waitingForSend(item) && findDelegationReceipt(item.id)?.state === "held") readyItem(item);
  }
  savePending();
  pumpReady(bus, approvalBus, runTarget);
}

export function acceptPeerTask(from: BotRecord, target: BotRecord, threadId: string, kind: "ask" | "delegation", state: MailState, id: string = newId(), root?: string, source?: { turnId?: string; turnLineId?: string; webhook?: boolean }): string {
  recordDelegationReceipt({ id, sourceThreadId: threadId, toBotId: target.id, toBotName: target.name, status: "queued", kind, deliver: "queued", state, root,
    ...(source?.webhook && { webhook: true }),
    source: { botId: from.id, threadId, turnLineId: source?.turnLineId, turnId: source?.turnId ?? turnRegistry.current(threadId)?.turnId ?? "" },
    target: { botId: target.id, ...(state === "dispatching" ? { threadId: target.threadId } : {}) } });
  return id;
}

function readyItem(item: PendingDelegationItem): void {
  const receipt = findDelegationReceipt(item.id);
  item.seq ??= ++readySeq;
  if (receipt) recordDelegationReceipt({ ...receipt, status: "queued", state: "ready", seq: item.seq });
}

function pumpReady(bus: CommsBus, approvalBus: ApprovalBus, runTarget: Parameters<typeof drainDelegations>[3]): void {
  const ready = [...pendingDelegations].flatMap(([threadId, items]) => items.map((item) => ({ threadId, item })))
    .filter(({ item }) => findDelegationReceipt(item.id)?.state === "ready")
    .sort((a, b) => (a.item.seq ?? 0) - (b.item.seq ?? 0));
  for (const { threadId, item } of ready) {
    if (!pendingDelegations.get(threadId)?.some((candidate) => candidate.id === item.id) || findDelegationReceipt(item.id)?.state !== "ready") continue;
    if (approvingItems.has(item.id)) continue;
    const from = item.fromBotId ? bus.store.conversationForBot(item.fromBotId, threadId)?.bot : bus.store.botByThread(threadId);
    const target = bus.store.bot(item.toBotId);
    if (!from || !target) {
      failQueued(bus, threadId, item, from ? `error: delegation to ${item.toBotId} failed — no such bot` : "error: delegation failed — source bot no longer belongs to this conversation");
      continue;
    }
    if (from.approvePeerComms && !item.approved) {
      approvingItems.add(item.id);
      updateReceipt(item.id, { state: "approval" });
      void requestPeerApproval(approvalBus, from, target, item.message, item.kind === "ask" ? "ask_bot" : "delegate_bot", threadId, item.root).then((verdict) => {
        if (findDelegationReceipt(item.id)?.state !== "approval") return;
        if (verdict !== "allow") return failQueued(bus, threadId, item, "the user denied this handoff", "denied");
        item.approved = true;
        updateReceipt(item.id, { state: "ready" });
        savePending();
      }).catch((error) => failQueued(bus, threadId, item, failedLine(error))).finally(() => {
        approvingItems.delete(item.id);
        pumpReady(bus, approvalBus, runTarget);
      });
      continue;
    }
    if (target.busy || (bus.senderBusy?.(target.id, target.threadId) ?? hasQueuedPrivateSends(target.id)) || dispatchingTargets.has(target.id)) {
      item.attempts++;
      savePending();
      patchDelegationChip(bus, item.id, { name: `Delegation to @${target.name} waiting - they're busy` });
      continue;
    }
    if (bus.beforePeer?.(target.id, target.threadId, () => pumpReady(bus, approvalBus, runTarget))) continue;
    dispatchingTargets.add(target.id);
    updateReceipt(item.id, { state: "dispatching", status: "running", target: { botId: target.id, threadId: target.threadId } });
    void processOne(bus, from, threadId, item, runTarget).catch((error) => failQueued(bus, threadId, item, failedLine(error))).finally(() => {
      acknowledgeDelegation(threadId, item.id);
      dispatchingTargets.delete(item.toBotId);
      pumpReady(bus, approvalBus, runTarget);
    });
  }
}

export function updateReceipt(id: string, patch: Partial<DelegationReceipt>, failed?: (error: unknown) => void): void {
  const receipt = findDelegationReceipt(id);
  if (receipt) recordDelegationReceipt({ ...receipt, ...patch }, failed);
}

const liveReceipts = () => receiptSnapshot().filter((receipt) => !orphans.has(receipt.id));

export function bindPeerTurn(threadId: string, turnId: string): void {
  for (const item of pendingDelegations.get(threadId) ?? []) {
    const sendId = afterSend.get(item);
    if (!sendId || !item.fromBotId) continue;
    // Stop follows the new turn, but an earlier queued line cannot release the handoff.
    item.turnId = turnId;
    if (!queuedSteeredMessage(item.fromBotId, threadId, sendId)) afterSend.delete(item);
  }
  // an alarm can run here while the job changes accounts
  if ((turnRegistry.current(threadId)?.owner ?? "peer") !== "peer") return;
  for (const receipt of liveReceipts()) {
    if (receipt.target?.threadId !== threadId || receipt.state !== "dispatching" && receipt.state !== "running") continue;
    updateReceipt(receipt.id, { state: "running", status: "running", target: { ...receipt.target, turnId } });
  }
}

/** The next account's turn owns what the ended one queued: its end sends it, its failure or Stop drops it. */
export function passDelegations(threadId: string, endedId: string, nextId: string): void {
  for (const item of pendingDelegations.get(threadId) ?? []) if (item.turnId === endedId) item.turnId = nextId;
}

const failedLine = (error: unknown) => `error: delegation failed — ${(error instanceof Error ? error.message : String(error)).slice(0, 120)}`;

function failQueued(bus: CommsBus, threadId: string, item: PendingDelegationItem, result: string, status: DelegationOutcome = "failed"): void {
  acknowledgeDelegation(threadId, item.id);
  finishDelegatedTurn(bus, { taskId: item.id, toBotId: item.toBotId, sourceThreadId: threadId, sourceBotId: item.fromBotId }, false, "", result);
  if (status === "denied") {
    updateReceipt(item.id, { status, state: "refused" });
    patchDelegationChip(bus, item.id, { name: `Delegation to @${bus.store.bot(item.toBotId)?.name ?? item.toBotId} denied by user`, ok: false });
  }
}

/** Remove one terminal handoff only after approval/dispatch has settled. */
function acknowledgeDelegation(threadId: string, itemId: string, failed?: (error: unknown) => void): void {
  const current = pendingDelegations.get(threadId);
  if (!current) return;
  const remaining = current.filter((item) => item.id !== itemId);
  if (remaining.length) pendingDelegations.set(threadId, remaining);
  else pendingDelegations.delete(threadId);
  savePending(failed);
}

export function stopPeerTasks(bus: CommsBus, threadId: string, interrupt: (botId: string, threadId: string, turnId?: string) => void): void {
  const receipts = liveReceipts();
  const roots = new Set(receipts.flatMap(task => task.sourceThreadId === threadId && task.root ? [task.root] : []));
  const own = receipts.filter(task => task.sourceThreadId === threadId || (task.root && roots.has(task.root)) ||
    (task.state === "ready" && bus.store.bot(task.toBotId)?.threadId === threadId));
  const tasks = own.filter(task => task.state && !terminalMailState(task.state));
  const failures: unknown[] = [];
  const failed = (error: unknown) => failures.push(error);
  for (const task of own) if (task.late) updateReceipt(task.id, { late: undefined }, failed);
  cancelPeerApprovalsForThread(threadId);
  for (const task of tasks) {
    updateReceipt(task.id, { state: "dropped", status: "dropped", result: "Cancelled.", finishedAt: Date.now() }, failed);
    acknowledgeDelegation(task.sourceThreadId, task.id, failed);
    if (task.state === "approval" && task.root) cancelPeerApprovalsForThread(task.sourceThreadId, task.source?.botId, task.root);
    try {
      patchDelegationChip(bus, task.id, { name: stillQueued(task) ? droppedLine(task.toBotName) : "Cancelled.", ok: false });
    } catch (error) {
      failures.push(error);
    }
  }
  for (const { target, root, state } of tasks) {
    if (!target?.threadId || (state !== "dispatching" && state !== "running")) continue;
    const turn = turnRegistry.current(target.threadId, target.botId);
    const owner = turn ?? turnRegistry.pending(target.threadId, target.botId);
    if (owner?.owner !== "peer" || owner.rootId !== (root ?? null) || (target.turnId && target.turnId !== turn?.turnId)) continue;
    if (root) cancelPeerApprovalsForThread(target.threadId, target.botId, root);
    interrupt(target.botId, target.threadId, turn?.turnId);
  }
  if (failures.length) throw failures[0];
}

/** Drop a thread's queued handoffs without running them, telling the user
 * they were dropped. Used when the queueing turn failed or was interrupted. */
export function discardDelegations(bus: CommsBus, threadId: string, sourceBotId?: string, turnId?: string, stopReason?: string | null): void {
  const list = pendingDelegations.get(threadId);
  if (!list?.length) return;
  const privateSourceId = bus.store.botByThread(threadId)?.id;
  const scoped = Boolean(sourceBotId || turnId);
  const dropped = list.filter((item) => (!sourceBotId || (item.fromBotId ?? privateSourceId) === sourceBotId)
    && (!turnId || item.turnId === turnId)
    && !(stopReason === "interrupted" && waitingForSend(item))
    && (!scoped || findDelegationReceipt(item.id)?.state === "held"
      || Boolean(turnId) && ["ready", "approval"].includes(findDelegationReceipt(item.id)?.state ?? "")));
  if (!dropped.length) return;
  const remaining = list.filter((item) => !dropped.includes(item));
  if (remaining.length) pendingDelegations.set(threadId, remaining);
  else pendingDelegations.delete(threadId);
  savePending();
  for (const item of dropped) {
    recordDelegationReceipt({
      id: item.id,
      sourceThreadId: threadId,
      toBotId: item.toBotId,
      toBotName: bus.store.bot(item.toBotId)?.name ?? item.toBotId,
      status: "dropped",
      result: "the delegating turn did not finish",
    });
  }
  // An unfiltered drop can span several room members; one status per source
  // keeps every dropped handoff attributable to the bot that queued it.
  const counts = new Map<string | undefined, number>();
  for (const item of dropped) {
    const toName = bus.store.bot(item.toBotId)?.name ?? item.toBotId;
    // a handoff with its own chip says so there; only the rest get the tally
    if (patchDelegationChip(bus, item.id, { name: droppedLine(toName), ok: false })) continue;
    const fromId = item.fromBotId ?? privateSourceId;
    counts.set(fromId, (counts.get(fromId) ?? 0) + 1);
  }
  for (const [fromId, count] of counts) {
    const from = fromId ? bus.store.bot(fromId) : null;
    appendDelegationActivity(
      bus,
      threadId,
      { name: `${count} queued delegation${count > 1 ? "s" : ""} dropped — the turn did not finish`, ok: false },
      from,
    );
  }
}

function settleOrphan(bus: CommsBus, receipt: DelegationReceipt): void {
  const end = orphanEnd(receipt);
  if (receipt.state === "finishing") {
    publishPeerReply(bus, receipt, true);
    recordDelegationReceipt(end);
  } else if (receipt.state && !terminalMailState(receipt.state)) {
    finishDelegatedTurn(bus, { taskId: receipt.id, toBotId: receipt.toBotId, sourceThreadId: receipt.sourceThreadId, sourceBotId: receipt.source?.botId }, false, "", end.result);
    if (end.state === "dropped") {
      updateReceipt(receipt.id, { status: "dropped", state: "dropped" });
      patchDelegationChip(bus, receipt.id, { name: droppedLine(receipt.toBotName), ok: false });
    }
  }
}

/** Drops what a dead run left queued. Its open handoffs are told their ends by settleOrphans, once the first page stands. */
export function discardOrphanedDelegations(bus: CommsBus): number {
  // with a list unread nobody can be told: the receipts keep it all for the next start
  if (bus.store.botsFile === "unreadable" || bus.store.groupsFile === "unreadable") {
    pendingDelegations.clear();
    return 0;
  }
  const threads = pendingThreads();
  for (const receipt of receiptSnapshot()) if (receipt.state && !terminalMailState(receipt.state)) orphans.set(receipt.id, undefined);
  for (const threadId of threads) {
    for (const item of pendingDelegations.get(threadId) ?? []) {
      if (!findDelegationReceipt(item.id)) recordDelegationReceipt({ id: item.id, sourceThreadId: threadId, toBotId: item.toBotId, toBotName: bus.store.bot(item.toBotId)?.name ?? item.toBotId, status: "dropped", result: "the delegating turn did not finish" });
    }
  }
  pendingDelegations.clear();
  savePending();
  return threads.length;
}

type NoteOlder = (threadId: string, mailKey: string, at: number) => Promise<void>;
let turns = Promise.resolve<unknown>(undefined);
const nextTurn = () => (turns = turns.then(() => setImmediate()));

async function tellOrphan(bus: CommsBus, receipt: DelegationReceipt, noteOlder: NoteOlder): Promise<void> {
  const { id, sourceThreadId, publish = [] } = receipt;
  // an ask that never queued got no line
  const queued = receipt.kind !== "ask" || receipt.seq ? [{ threadId: sourceThreadId, mailKey: `${id}:status:${sourceThreadId}` }] : [];
  try {
    await nextTurn();
    await Promise.all([...queued, ...publish].map(({ threadId, mailKey }) => noteOlder(threadId, mailKey, receipt.finishedAt)));
    await nextTurn();
    settleOrphan(bus, receipt);
    orphans.delete(id);
  } catch (error) {
    // its receipt is still open, so the next start tells it; one that fails never stops the rest
    console.error("delegations: could not tell a handoff's end, it waits for the next start", error);
  }
}

/** Tells the open handoffs of a dead run their ends, one a turn, and ends once those with a line in `threadId` are told. `noteOlder` finds the lines the store does not know by their key yet. */
export async function settleOrphans(bus: CommsBus, noteOlder: NoteOlder, threadId?: string): Promise<void> {
  for (const [id, begun] of orphans) if (!begun) orphans.set(id, tellOrphan(bus, findDelegationReceipt(id)!, noteOlder));
  await Promise.all([...orphans].map(([id, told]) => {
    const { sourceThreadId, publish = [] } = findDelegationReceipt(id)!;
    return !threadId || threadId === sourceThreadId || publish.some((line) => line.threadId === threadId) ? told : undefined;
  }));
}

/** Drop every queue this bot owns, wherever it queued them. A room queue lives
 * on the room thread, so deleting the bot would strand it there without a
 * sender. Call this before the bot record disappears. */
export function discardDelegationsFrom(bus: CommsBus, sourceBotId: string): void {
  const threads = new Set(
    pendingDelegationSnapshot()
      .filter((queued) => queued.sourceBotId === sourceBotId)
      .map((queued) => queued.sourceThreadId),
  );
  for (const threadId of threads) {
    const held = (pendingDelegations.get(threadId) ?? []).filter((item) => item.fromBotId === sourceBotId && ["held", "ready", "approval"].includes(findDelegationReceipt(item.id)?.state ?? "held"));
    for (const item of held) {
      acknowledgeDelegation(threadId, item.id);
      updateReceipt(item.id, { status: "dropped", state: "dropped", result: "source bot deleted" });
      patchDelegationChip(bus, item.id, { name: droppedLine(bus.store.bot(item.toBotId)?.name ?? item.toBotId), ok: false });
    }
  }
  for (const receipt of liveReceipts()) {
    if (receipt.toBotId !== sourceBotId || !receipt.state || terminalMailState(receipt.state)) continue;
    finishDelegatedTurn(bus, { taskId: receipt.id, toBotId: sourceBotId, sourceThreadId: receipt.sourceThreadId, sourceBotId: receipt.source?.botId }, false, "", `error: delegation to ${receipt.toBotId} failed — no such bot`);
    acknowledgeDelegation(receipt.sourceThreadId, receipt.id);
  }
}

async function processOne(
  bus: CommsBus,
  from: BotRecord,
  sourceThreadId: string,
  item: PendingDelegationItem,
  runTarget: Parameters<typeof drainDelegations>[3],
): Promise<void> {
  const sender = from;
  const target = bus.store.bot(item.toBotId);
  if (!target) throw new Error("no such bot");
  const channel = getOrCreateChannel(bus.store, sender, target);
  const body = channel.threadId === sourceThreadId ? undefined : item.message;
  const delivered = patchDelegationChip(bus, item.id, { name: `Delivered to @${target.name}` }, commLink(channel, target), body);
  mirrorExchange(bus, sender, target, item.message, channel, sourceThreadId, !delivered);
  const line = item.kind === "ask" && findDelegationReceipt(item.id)?.source?.turnLineId;
  const answer = line && bus.store.groupAnswer(sourceThreadId, line, target.id);
  if (answer) {
    finishDelegatedTurn(bus, { taskId: item.id, toBotId: target.id, sourceThreadId, sourceBotId: sender.id, channelId: channel.id, ask: true }, true, answer.text);
    return;
  }
  const tail: [ForumPeerScope?, boolean?] = item.webhook ? [item.forumScope, true] : item.forumScope ? [item.forumScope] : [];
  await runTarget(
    item.toBotId,
    delegatedPrompt(sender, item),
    item.depth + 1,
    sourceThreadId,
    channel,
    item.id,
    sender.id,
    `${item.message}${reasonLine(item)}`,
    item.root,
    item.ownerChats,
    item.attended,
    ...tail,
  );
}

const reasonLine = (item: PendingDelegationItem) => item.reason ? `\n\n[Reason: ${item.reason}]` : "";

const delegatedPrompt = (sender: BotRecord, item: PendingDelegationItem) =>
  peerMessagePrompt(sender, `${item.message}${reasonLine(item)}`, item.kind === "ask" ? "ask" : "delegation");

/** A delegated turn on the target's own thread, watched until it ends. */
export interface DelegatedTurn {
  engine?: string;
  inline?: true;
  channelId?: string;
  toBotId: string;
  taskId?: string;
  sourceThreadId?: string;
  sourceBotId?: string;
  /** An ask that outlived its wait. */
  ask?: true;
  /** Backstop for a pane note that still reached this turn: the reply before it; later text answers the note. */
  answer?: string;
}

/** Settle one delegated turn and return whether its sender got the outcome. */
export function finishDelegatedTurn(
  bus: CommsBus,
  turn: DelegatedTurn,
  ok: boolean,
  reply = "",
  failureName = "Delegated turn did not finish",
): boolean {
  reply = peerReplyText(turn.answer ?? reply);
  const target = bus.store.bot(turn.toBotId);
  const existing = turn.taskId ? findDelegationReceipt(turn.taskId) : null;
  if (existing?.state && terminalMailState(existing.state)) return false;
  // tool calls or summaries only: a blank success would read as an answer
  if (ok && !reply.trim()) {
    ok = false;
    failureName = `No reply from @${target?.name ?? turn.toBotId}`;
  }
  const channel = turn.channelId ? bus.store.group(turn.channelId) : undefined;
  const sender = turn.sourceBotId ? bus.store.bot(turn.sourceBotId) : turn.sourceThreadId ? bus.store.botByThread(turn.sourceThreadId) : undefined;
  if (turn.taskId && turn.sourceThreadId) {
    const terminal: DelegationReceipt = {
      ...existing, id: turn.taskId, sourceThreadId: turn.sourceThreadId, toBotId: turn.toBotId,
      toBotName: target?.name ?? existing?.toBotName ?? turn.toBotId,
      status: ok ? "done" : "failed", state: ok ? "done" : "failed", result: redactSecretsInText(ok ? reply : failureName),
      finishedAt: Date.now(), kind: existing?.kind ?? (turn.ask ? "ask" : "delegation"), deliver: existing?.deliver ?? "queued",
      source: existing?.source ?? (sender ? { botId: sender.id, threadId: turn.sourceThreadId, turnId: "" } : undefined),
    };
    terminal.publish = replyDestinations(bus, terminal, false, turn.engine);
    recordDelegationReceipt({ ...terminal, state: "finishing" });
    publishPeerReply(bus, terminal);
    recordDelegationReceipt(terminal);
    if (target) settleDelegationChip(bus, target, turn.sourceThreadId, channel, turn.taskId, ok ? `@${target.name} replied` : failureName, ok);
    if (!turn.inline) wakeForPeerReply(bus, terminal);
    return terminal.publish.length > 0;
  }
  if (target && ok && reply.trim()) mirrorReply(bus, target, reply, channel, turn.engine);
  else if (target) mirrorActivity(bus, target, channel, failureName, false);
  return false;
}

/** A dispatched handoff whose target had no thread to watch: settle it as failed. */
export function failUnwatchedDelegation(taskId: string, sourceThreadId: string, toBotId: string, toBotName: string, result: string, bus?: CommsBus): boolean {
  if (bus) return finishDelegatedTurn(bus, { taskId, sourceThreadId, toBotId, sourceBotId: findDelegationReceipt(taskId)?.source?.botId }, false, "", result);
  recordDelegationReceipt({ id: taskId, sourceThreadId, toBotId, toBotName, status: "failed", result });
  return false;
}

/** Test helper: how many items remain queued for a thread. */
export function _pendingCount(threadId: string): number {
  return pendingDelegations.get(threadId)?.length ?? 0;
}

/** Test helper: forget the in-memory queue (a simulated restart). */
export function _resetPending(): void {
  pendingDelegations.clear();
  orphans.clear();
  dispatchingTargets.clear();
  approvingItems.clear();
  savedPending = undefined;
  readySeq = 0;
  resetDelegationReceipts();
}
