// Quick answers: while a bot works, a short question goes to its read-only helper first.
// The helper's answer lands as a row under the ask; a HANDOFF goes down today's busy path.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { isVoiceLine } from "../shared/live-call.ts";
import { isOpenRequest, scanQuestion, takenBack } from "../shared/open-question.ts";
import { writeFileAtomic } from "./atomic.ts";
import { logReplyClaims } from "./claim-check.ts";
import { DATA_DIR } from "./config.ts";
import { estimateContextTokens } from "./context-compaction.ts";
import { callLinesSinceLastUserTurn, callLinesTaken } from "./live-call.ts";
import type { ModelSelection, ProviderInstance, RuntimeEvent } from "./contracts.ts";
import { steerUntilTaken } from "./note-steer.ts";
import { endsNoteWindow } from "./pane-wake.ts";
import { openPeerLines } from "./peer-user-reply.ts";
import { isOrder, nominate } from "./quick-route.ts";
import type { QuickBot, QuickResult } from "./side-chat.ts";
import { handingOffAsk, isSendCancelled, queueSteeredMessage, stopReplyRow, type RetryAccount } from "./steer-queue.ts";
import type { BotRecord, Message, Store } from "./store.ts";
import { quickReplyTaken } from "./turn-reply.ts";

const BLOCK_HEAD =
  "[Your earlier fast replies in this chat, posted while you were busy. They are your own words. If one was wrong or is now out of date, correct it in one short line in your own voice, e.g. \"Correction: it's in your projects folder, not your desktop.\" Never say it came from anyone but you:]";
const NOTE_HEAD =
  "[Wink note, automated, not from the person. You already posted this reply in this chat. Do not repeat it. Use it only if it changes your current work, and then say only what changes. If it was wrong or is now out of date, correct it in one short line in your own voice, e.g. \"Correction: it's in your projects folder, not your desktop.\" Never say it came from anyone but you. The user's own words decide; if they don't match what you asked (like 'both' for 3 items), take every item or ask one short question.]";
const BLOCK_PAIRS = 6;
const BLOCK_TOKENS = 1_500;
const INDEX_FILE = join(DATA_DIR, "quick-asks.json");
// engines that passed the real-engine accuracy bar
const QUICK_ENGINES: ReadonlySet<string> = new Set(["claudeAgent"]);

export type QuickAsk = (bot: QuickBot, threadId: string, ask: { text: string; notes?: string; earlier?: string[] }) => Promise<QuickResult>;

export interface QuickGate {
  bot: BotRecord;
  threadId: string;
  text: string;
  instance: ProviderInstance | null | undefined;
  messages: Message[];
  deliverAfter: boolean;
  replyTo?: Message;
  queueId?: string;
  answersCard?: string;
  room: boolean;
  accountReady: boolean;
}

/** Gate 0, then the rules. Any doubt goes to the bot. */
function route(gate: QuickGate): ReturnType<typeof nominate> {
  const { bot, threadId } = gate;
  if (!bot.busy || bot.threadId !== threadId) return "main";
  if (gate.deliverAfter || gate.replyTo || gate.queueId || gate.answersCard || gate.room || !gate.accountReady) return "main";
  if (!gate.instance || !QUICK_ENGINES.has(gate.instance.driverKind)) return "main";
  if (!gate.instance.fork && !gate.instance.generateText) return "main";
  // typing answers a pinned card without choices, or a tapped choice's text
  const question = scanQuestion(gate.messages)?.card;
  if (question && (!question.staysOpen || !question.options?.length || question.options.includes(gate.text.trim()))) return "main";
  if (gate.messages.some(isOpenRequest)) return "main";
  // a turn in another thread (a room hand-off, a routine) cannot take the line, so the helper answers or hands off any of it
  if ((bot.activeThreadId ?? threadId) !== threadId) return "quick";
  return nominate(gate.text);
}

export const routesQuick = (gate: QuickGate) => route(gate) === "quick";
/** Steered to the bot as the person's own words, for it to answer in its reply. */
export const routesAck = (gate: QuickGate) => route(gate) === "ack";

// Earlier lines a running helper is replying to, so two helpers at once never both cover one.
const covering = new Set<string>();
// A row saved before takenBy holds the bot's own thumbs up, salute or fire as its claim instead.
const OLD_MARKS: ReadonlySet<string> = new Set(["👍", "🫡", "🔥"]);
const takenByBot = (row: Message, botId: string) =>
  row.takenBy !== undefined ? row.takenBy === botId : Boolean(row.reactions?.some((mark) => mark.by === botId && OLD_MARKS.has(mark.emoji)));
/** The bot answers this line in its own reply; saved on the row, so no fast reply covers it, before or after a restart. */
export function takeLine(store: Pick<Store, "patchRow">, threadId: string, botId: string, line: Message): void {
  if (line.takenBy !== botId) store.patchRow(threadId, line.id, { takenBy: botId });
}
const COVER_ROWS = 4;
const COVER_CHARS = 500;

/** Typed lines before `ask` in its busy turn that no fast reply covers yet, oldest first: a send that waited and then joined the turn, an ask handed to the bot. Automated rows, card taps and call lines never count. */
function unansweredBefore(path: Message[], ask: Message, botId: string, threadId: string) {
  const at = path.findIndex((row) => row.id === ask.id);
  const replied = new Set(path.flatMap(row => {
    if (row.role !== "bot" || row.kind !== "text" || !row.text?.trim() || row.roomEcho || row.comm || row.summarized || row.replySource === "summary") return [];
    if (row.quick) return row.quick.state === "answer" && !row.quick.receipt ? [row.quick.askId, ...row.quick.covers ?? []] : [];
    return row.replyToId ? [row.replyToId] : [];
  }));
  const found: Message[] = [];
  const live = openPeerLines(threadId, botId, path);
  const open = new Set(live);
  for (let index = at - 1; index >= 0 && found.length < COVER_ROWS; index--) {
    const row = path[index]!;
    // the bot's own reply answered what came before it; a line that started the turn is that turn's work
    if (endsNoteWindow(row) || (row.role === "bot" && row.kind === "text" && !row.quick && !row.roomEcho && !row.comm && !row.summarized && !row.beforeLine && row.replySource !== "summary" && !row.replyToId && !isVoiceLine(row) && row.text?.trim())) break;
    if (row.role !== "user" || row.kind !== "text" || !row.text?.trim() || row.from || row.call || row.answersCard || row.quick?.state === "asked" || takenBack(row)) continue;
    if (replied.has(row.id) || covering.has(row.id) || row.stopped || row.reactions?.some(mark => mark.by === botId)) continue;
    if (takenByBot(row, botId) || live.has(row.id)) open.add(row.id);
    else found.push(row);
  }
  return { earlier: found.reverse(), open: path.slice(0, at).filter(row => open.has(row.id) && !row.call && !row.answersCard && !row.from && row.text?.trim()) };
}

const releaseReply = (id: string) => void covering.delete(id);

/** The earlier lines this helper run replies to as well, held with the ask until it ends. */
function claimEarlier(store: Pick<Store, "activePath">, threadId: string, ask: Message, botId: string) {
  const { earlier, open } = unansweredBefore(store.activePath(threadId), ask, botId, threadId);
  const ids = [ask.id, ...earlier.map((row) => row.id)];
  for (const id of ids) covering.add(id);
  return { earlier, open, release: () => ids.forEach(releaseReply) };
}

/** A fast reply already covers this line. */
const coveredBy = (path: Message[], id: string) => path.some((row) => row.role === "bot" && row.quick?.state === "answer" && (row.quick.askId === id || row.quick.covers?.includes(id)));

/** The asked lines of one fast reply, oldest first. */
function asked(messages: Message[], covers: string[] | undefined, ask: Message): string {
  const earlier = (covers ?? []).map((id) => messages.find((row) => row.id === id)?.text?.trim()).filter(Boolean);
  return [...earlier, ask.text?.trim()].map((text) => `Q: ${text}`).join("\n");
}

// The answers a thread's starting turn carries in its block, until that turn's first model event.
const carried = new Map<string, string[]>();
const MODEL_EVENTS: ReadonlySet<string> = new Set(["content.delta", "item.started", "item.completed"]);

/** Answered quick asks since the last real user turn the bot has not taken in, newest kept. A turn names its thread to carry them. */
export function quickAnswersSinceLastUserTurn(messages: Message[], excludeIds: ReadonlySet<string>, boundId?: string, turnThreadId?: string): string[] {
  const pairs: string[] = [];
  const ids: string[] = [];
  let tokens = estimateContextTokens([{ text: BLOCK_HEAD }]);
  for (let index = messages.length - 1; index >= 0 && pairs.length < BLOCK_PAIRS; index--) {
    const message = messages[index]!;
    if (message.id === boundId) break;
    if (excludeIds.has(message.id)) continue;
    if ("webhook" in message && message.webhook) {
      if (message.role === "bot" && message.kind === "text" && message.text?.trim()) {
        const reply = "Bot reply: " + message.text.trim();
        tokens += estimateContextTokens([{ text: reply }]);
        if (tokens > BLOCK_TOKENS) break;
        pairs.unshift(reply);
      }
      continue;
    }
    if (endsNoteWindow(message)) break;
    const quick = message.quick;
    if (quick?.state !== "answer" || quick.noted || !message.text?.trim()) continue;
    const ask = messages.find((row) => row.id === quick.askId);
    if (!ask?.text?.trim()) continue;
    const pair = `${asked(messages, quick.covers, ask)}\nA: ${message.text.trim()}`;
    tokens += estimateContextTokens([{ text: pair }]);
    if (tokens > BLOCK_TOKENS) break;
    pairs.unshift(pair);
    ids.push(message.id);
  }
  if (turnThreadId) carried.set(turnThreadId, ids);
  return pairs.length ? [[BLOCK_HEAD, ...pairs].join("\n")] : [];
}

/** A driver that requires an answer supplies its verdict at completion. */
export function quickAnswersTaken(store: Pick<Store, "row" | "patchRow" | "botByThread">, event: RuntimeEvent, answered?: boolean): void {
  const ids = carried.get(event.threadId);
  const ended = event.type === "turn.completed" || event.type === "session.exited";
  if (!ended && !MODEL_EVENTS.has(event.type)) return;
  const taken = answered ?? !ended;
  callLinesTaken(store, event.threadId, event.threadId, taken);
  if (!ids) return;
  carried.delete(event.threadId);
  if (!taken) return;
  for (const id of ids.toReversed()) {
    const row = store.row(event.threadId, id);
    if (row?.quick) store.patchRow(event.threadId, id, { quick: { ...row.quick, noted: true } });
  }
}

export interface QuickDeps {
  store: Pick<Store, "bot" | "activePath" | "messagesFor" | "row" | "loaded" | "appendMessage" | "patchMessage" | "patchRow">;
  instance(bot: BotRecord, threadId: string): ProviderInstance | null | undefined;
  ask: QuickAsk;
  userName: string;
  /** The model picked when the line was sent. */
  selection?: ModelSelection;
  /** Today's busy delivery of the ask's own text. */
  handoff(ask: Message): Promise<void>;
  drain(): void;
  usage?: { start(botId: string, threadId: string, id: string): void; settle(id: string): void };
}

type AskStore = Pick<Store, "activePath" | "appendMessage" | "patchMessage" | "patchRow">;

/** Still on the active path with its text and not yet handed to the bot; an edit or rewind drops it on purpose. */
export const pending = (store: Pick<Store, "activePath">, threadId: string, ask: Message) =>
  !isSendCancelled(ask.id) && !handingOffAsk(threadId, ask.id) &&
  store.activePath(threadId).some((row) => row.id === ask.id && row.text === ask.text && !row.steered && row.quick?.state !== "handoff");

/** The ask as the bot's ordinary next turn in its own thread, else the failed-send row. */
function queueAsk(store: AskStore, botId: string, threadId: string, ask: Message, selection?: ModelSelection, seq?: number, retryAccount?: RetryAccount): void {
  try {
    const queued = queueSteeredMessage(botId, threadId, ask.text ?? "", { selection, rowId: ask.id, seq, retryAccount });
    store.patchRow(threadId, ask.id, { quick: { state: "handoff" }, queueId: queued.id });
  } catch (error) {
    store.patchRow(threadId, ask.id, { quick: undefined });
    couldNotStart(store, threadId, error);
  }
}

function couldNotStart(store: AskStore, threadId: string, error: unknown): void {
  const name = `error: queued message could not start - ${error instanceof Error ? error.message : String(error)}`;
  store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name, ok: false } });
}

// Asks a Stop handed back, by id since an ask need not carry a sendId; only a late answer still lands.
const stopped = new Set<string>();
export const askStopped = (ask: Message) => stopped.has(ask.id);

/** A recorded steer the engine dropped later goes once to the queue in its own thread. */
export function requeueDroppedAsk(store: AskStore, botId: string, threadId: string, ask: Message, drain: () => void, selection?: ModelSelection, seq?: number, retryAccount?: RetryAccount): void {
  if (stopped.has(ask.id) || !store.activePath(threadId).some((row) => row.id === ask.id && row.text === ask.text && row.steered && row.quick?.state === "handoff")) return;
  store.patchMessage(threadId, ask.id, { steered: undefined });
  queueAsk(store, botId, threadId, ask, selection, seq, retryAccount);
  drain();
}

/** A dropped line keeps its row and the queue drains into it. */
export function requeueDroppedCall(store: AskStore & Pick<Store, "row" | "activePathBack">, botId: string, threadId: string, row: Message, drain: () => void, prompt?: string, selection?: ModelSelection, seq?: number, retryAccount?: RetryAccount): void {
  const path = store.activePath(threadId);
  // a fast reply already answered it, so a requeue would answer it twice
  if (stopped.has(row.id) || coveredBy(path, row.id) || !path.some((message) => message.id === row.id && message.steered)) return;
  try {
    const queued = queueSteeredMessage(botId, threadId, row.text ?? "", { sendId: row.sendId, call: row.call, answersCard: row.answersCard, replyToId: row.replyToId, pasted: row.pasted, peerPicks: row.peerPicks, prompt, selection, rowId: row.id, seq, retryAccount }, store);
    if (queued.skipped) return;
    store.patchMessage(threadId, row.id, { steered: undefined, queueId: queued.id, queued: true });
  } catch (error) {
    store.patchMessage(threadId, row.id, { steered: undefined });
    couldNotStart(store, threadId, error);
    return;
  }
  drain();
}

// Asks whose job is running, so a restart finds the ones left in another task without reading every thread.
type RunningAsk = { botId: string; threadId: string; askId?: string; selection?: ModelSelection };
const running = new Map<string, RunningAsk>();
let saving = false;

function saveRunning(): void {
  if (saving) return;
  saving = true;
  // after the send's response, one write per tick
  setImmediate(() => {
    saving = false;
    try {
      mkdirSync(DATA_DIR, { recursive: true });
      writeFileAtomic(INDEX_FILE, JSON.stringify([...running.values()]), { mode: 0o600 });
    } catch (error) {
      console.warn(`[quick] could not save running asks: ${error}`.replace(/\s+/g, " "));
    }
  });
}

export function trackQuickAsk(botId: string, threadId: string, askId: string, selection?: ModelSelection): () => void {
  running.set(askId, { botId, threadId, askId, selection });
  saveRunning();
  return () => {
    if (running.delete(askId)) saveRunning();
  };
}

function savedAsks(): RunningAsk[] {
  try {
    const rows: unknown = JSON.parse(readFileSync(INDEX_FILE, "utf8"));
    return Array.isArray(rows) ? rows.filter((row) => typeof row?.botId === "string" && typeof row?.threadId === "string") : [];
  } catch {
    return [];
  }
}

/** Stop: no ask of this bot starts a turn or a queue later, even after a restart. */
export function cancelQuickAsks(store: Pick<Store, "unansweredAsks" | "onActivePath" | "activePathBack" | "patchMessage">, _botId: string, threadIds: string[]): void {
  const failures: unknown[] = [];
  for (const threadId of new Set(threadIds)) {
    const asks = store.unansweredAsks(threadId);
    for (const id of store.onActivePath(threadId, asks.map((ask) => ask.id))) {
      stopped.add(id);
      // a stopped ask reads as handed off, so it is neither pending nor recovered
      stopReplyRow(id, () => store.patchMessage(threadId, id, { quick: { state: "handoff" } }), failures);
    }
    for (const row of store.activePathBack(threadId, {})) {
      if (endsNoteWindow(row)) break;
      if (row.steered) stopped.add(row.id);
    }
  }
  if (failures.length) throw failures[0];
}

// the last run's index, read once per store: this run's sends rewrite the file before the boot reads take their list
const lastRun = new WeakMap<object, RunningAsk[]>();

/** The open chats plus the threads of asks still running at shutdown; no other thread can hold a recovered ask. */
export function quickAskThreads(store: Pick<Store, "bots" | "taskByThread">): Map<string, string> {
  const threads = new Map(store.bots.map((bot) => [bot.threadId, bot.id]));
  if (!lastRun.has(store)) lastRun.set(store, savedAsks());
  for (const { botId, threadId } of lastRun.get(store)!) if (store.taskByThread(botId, threadId)) threads.set(threadId, botId);
  return threads;
}

type RecoveryStore = AskStore & Pick<Store, "bots" | "taskByThread" | "activePathBack" | "loaded" | "unansweredAsks">;
type FoundAsk = { id: string; at: number };

const recovering = new Map<string, Promise<void>>();
// the chats the boot reads have not recovered yet, each with its bot
const unrecovered = new Map<string, string>();
let recoverNow: ((threadId: string, botId: string) => Promise<void>) | undefined;

/** A send to this chat waits here first, so a recovered ask still queues ahead of it; before the boot reads land, it recovers this chat alone. */
export function quickAskRecovery(threadId: string): Promise<void> | undefined {
  const botId = unrecovered.get(threadId);
  if (botId !== undefined && recoverNow) {
    unrecovered.delete(threadId);
    const done: Promise<void> = recoverNow(threadId, botId).finally(() => {
      if (recovering.get(threadId) === done) recovering.delete(threadId);
    });
    recovering.set(threadId, done);
  }
  return recovering.get(threadId);
}

/** Boot: an unanswered ask whose job died with the last run goes to its bot once, as an ordinary turn. `asks` come from boot-reads.ts; with `onDemand`, a send that comes first reads its own chat's asks and drains them. */
export function recoverQuickAsks(store: RecoveryStore, asks: Promise<Array<FoundAsk & { threadId: string }>>, onDemand?: { read: (threadId: string) => Promise<FoundAsk[]>; drain: () => void }): Promise<void> {
  const threads = quickAskThreads(store);
  for (const [threadId, botId] of threads) unrecovered.set(threadId, botId);
  recoverNow = onDemand && (async (threadId, botId) => {
    let found: FoundAsk[] | undefined;
    try {
      if (!store.loaded(threadId)) found = await onDemand.read(threadId);
    } catch (error) {
      console.error("cold quick ask read failed; the store answers", threadId, error);
    }
    if (!recoverThread(store, botId, threadId, found ?? store.unansweredAsks(threadId))) return;
    saveRunning();
    onDemand.drain();
  });
  const done = asks.then((found) => {
    for (const [threadId, botId] of threads) {
      // a send already recovered it
      if (unrecovered.delete(threadId)) recoverThread(store, botId, threadId, found.filter((ask) => ask.threadId === threadId));
    }
    if (running.size || lastRun.get(store)?.length) saveRunning();
  }).finally(() => {
    for (const threadId of threads.keys()) if (recovering.get(threadId) === done) recovering.delete(threadId);
  });
  for (const threadId of threads.keys()) recovering.set(threadId, done);
  return done;
}

/** Queues the found asks still open on the chat's path, oldest first; returns how many. */
function recoverThread(store: RecoveryStore, botId: string, threadId: string, found: FoundAsk[]): number {
  const ids = new Map(found.map((ask) => [ask.id, ask.at]));
  if (!ids.size) return 0;
  const path: Message[] = [];
  // newest first by key, and only until every ask is seen: timestamps need not fall along the path
  let left = ids.size;
  // an answer that landed after the boot read sits newer on the path than its ask, so the walk meets it first
  const answered = new Set<string>();
  for (const row of store.activePathBack(threadId)) {
    if (row.role === "bot" && row.quick?.askId) answered.add(row.quick.askId);
    if (ids.has(row.id)) {
      left--;
      if (row.quick?.state === "asked" && !answered.has(row.id) && !isSendCancelled(row.id)) path.push(row);
    }
    if (!left) break;
  }
  for (const ask of path.toReversed()) queueAsk(store, botId, threadId, ask, lastRun.get(store)?.find((run) => run.askId === ask.id)?.selection);
  return path.length;
}

type HelperDeps = Omit<QuickDeps, "handoff" | "drain">;

async function askHelper(deps: HelperDeps, instance: ProviderInstance, botId: string, threadId: string, ask: Message, earlier: Message[], open: Message[]): Promise<QuickResult> {
  const usageId = `quick:${ask.id}`;
  let result: QuickResult = { route: "handoff", ms: 0 };
  deps.usage?.start(botId, threadId, usageId);
  try {
    const messages = deps.store.activePath(threadId).filter((message) => message.id !== ask.id);
    const calls = ask.call ? callLinesSinceLastUserTurn(messages, new Set()) : [];
    const line = (row: Message) => row.text!.trim().replace(/\s+/g, " ").slice(0, COVER_CHARS);
    const working = open.length ? [`[You are working on these earlier lines. No answer has reached the person yet. Mention that if relevant. Do not answer them again.]\n${JSON.stringify(open.map(line))}`] : [];
    const notes = [...quickAnswersSinceLastUserTurn(messages, new Set()), ...calls, ...working].join("\n\n");
    const lines = earlier.map(line);
    result = await deps.ask({ instance, messages, userName: deps.userName }, threadId, { text: ask.text ?? "", notes, ...(lines.length ? { earlier: lines } : {}) });
  } catch {}
  deps.usage?.settle(usageId);
  console.info(`[quick] ${JSON.stringify({ id: usageId, accountId: instance.instanceId, route: result.route, ms: result.ms, ...(earlier.length ? { covers: earlier.length } : {}), ...result.usage })}`);
  return result;
}

/** Runs one ask after the send returned: answer row plus live note, or handoff. */
export async function answerQuick(deps: QuickDeps, botId: string, threadId: string, ask: Message): Promise<void> {
  const { store } = deps;
  const bot = store.bot(botId);
  const instance = bot ? deps.instance(bot, threadId) : null;
  const text = ask.text ?? "";
  if (isOrder(text)) {
    if (!bot || !pending(store, threadId, ask)) return;
    takeLine(store, threadId, botId, ask);
    // this route never gave the bot the order, so it waits for the bot's next turn here
    queueAsk(store, botId, threadId, ask, deps.selection);
    deps.drain();
    return;
  }
  const claim = claimEarlier(store, threadId, ask, botId);
  try {
    await answerWith(deps, botId, threadId, ask, instance, claim.earlier, claim.open);
  } finally {
    claim.release();
  }
}

/** The helper's reply to the ask and the earlier lines it covers, or the handoff. */
async function answerWith(deps: QuickDeps, botId: string, threadId: string, ask: Message, instance: ProviderInstance | null | undefined, earlier: Message[], open: Message[]): Promise<void> {
  const { store } = deps;
  const result: QuickResult = instance ? await askHelper(deps, instance, botId, threadId, ask, earlier, open) : { route: "handoff", ms: 0 };
  const current = store.bot(botId);
  // a stopped ask still takes its late answer; one handed to the bot any other way is the bot's
  const live = stopped.has(ask.id) ? store.activePath(threadId).some((row) => row.id === ask.id && row.text === ask.text) : pending(store, threadId, ask);
  if (!current || !live) return;
  if (result.route === "handoff" || !result.text) {
    if (pending(store, threadId, ask)) takeLine(store, threadId, botId, ask);
    // A turn can end or be claimed under a try; the second takes the idle or queue path.
    for (let tries = 0; tries < 2 && pending(store, threadId, ask); tries++) {
      try {
        return await deps.handoff(ask);
      } catch (error) {
        console.warn(`[quick] handoff failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!pending(store, threadId, ask)) return;
    queueAsk(store, botId, threadId, ask, deps.selection);
    deps.drain();
    return;
  }
  // the bot's own reply already stands under the ask; a late answer could contradict it
  if (!current.busy && !stopped.has(ask.id) && repliedUnder(store.activePath(threadId), ask)) {
    queueAsk(store, botId, threadId, ask, deps.selection);
    deps.drain();
    return;
  }
  await land(store, instance, current, threadId, ask, result.text, earlier);
}

const repliedUnder = (path: Message[], ask: Message) => {
  const asked = path.findIndex((row) => row.id === ask.id);
  return asked >= 0 && path.slice(asked + 1).some((row) => row.role === "bot" && row.kind === "text" && !row.quick && !isVoiceLine(row) && row.text?.trim());
};

/** The helper's reply as a row under the ask, then a note to the bot while it still works there. */
async function land(store: QuickDeps["store"], instance: ProviderInstance | null | undefined, current: BotRecord, threadId: string, ask: Message, text: string, earlier: Message[] = []): Promise<void> {
  const quick: NonNullable<Message["quick"]> = { state: "answer", askId: ask.id };
  // an edit or rewind while the helper ran takes a line out of the cover
  const path = earlier.length ? store.activePath(threadId) : [];
  const covered = earlier.filter((row) => path.some((line) => line.id === row.id && line.text === row.text));
  if (covered.length) quick.covers = covered.map((row) => row.id);
  const answer = store.appendMessage(threadId, { role: "bot", kind: "text", text, engine: instance?.driverKind, quick });
  logReplyClaims(DATA_DIR, { threadId, messageId: answer.id, botId: current.id, quick: true, text, rows: [], before: () => store.loaded(threadId) ? store.messagesFor(threadId) : undefined });
  if (!current.busy || current.threadId !== threadId || (current.activeThreadId ?? threadId) !== threadId) return;
  const note = `${NOTE_HEAD} ${[...covered, ask].map((row) => `Q: ${row.text?.trim()}`).join(" ")} A: ${text}`;
  const taken = quickReplyTaken(threadId, ask, answer);
  await steerUntilTaken(instance?.adapter, threadId, note, () => {
    const row = store.row(threadId, answer.id);
    if (!row?.quick) return;
    store.patchMessage(threadId, answer.id, { quick: { ...row.quick, noted: true } });
    taken();
  })?.catch(() => false);
}
