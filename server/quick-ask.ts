// Older versions saved questions and answers separately while a bot was busy.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { DATA_DIR } from "./config.ts";
import { estimateContextTokens } from "./context-compaction.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { endsNoteWindow } from "./pane-wake.ts";
import { queueSteeredMessage } from "./steer-queue.ts";
import type { Message, Store } from "./store.ts";

const BLOCK_HEAD = "[Earlier replies already shown in this chat.]";
const BLOCK_PAIRS = 6;
const BLOCK_TOKENS = 1_500;
const INDEX_FILE = join(DATA_DIR, "quick-asks.json");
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

/** Marks the carried answers noted on the turn's first model event; a turn that ends before it leaves them for the next. */
export function quickAnswersTaken(store: Pick<Store, "row" | "patchRow">, event: RuntimeEvent): void {
  const ids = carried.get(event.threadId);
  const ended = event.type === "turn.completed" || event.type === "session.exited";
  if (!ids || (!ended && !MODEL_EVENTS.has(event.type))) return;
  carried.delete(event.threadId);
  if (ended) return;
  for (const id of ids.toReversed()) {
    const row = store.row(event.threadId, id);
    if (row?.quick) store.patchRow(event.threadId, id, { quick: { ...row.quick, noted: true } });
  }
}

type AskStore = Pick<Store, "activePath" | "appendMessage" | "patchMessage" | "patchRow">;

/** The ask as the bot's ordinary next turn in its own thread, else the failed-send row. */
function queueAsk(store: AskStore, botId: string, threadId: string, ask: Message): void {
  try {
    const queued = queueSteeredMessage(botId, threadId, ask.text ?? "");
    store.patchRow(threadId, ask.id, { quick: { state: "handoff" }, queueId: queued.id });
  } catch (error) {
    store.patchRow(threadId, ask.id, { quick: undefined });
    const name = `error: queued message could not start - ${error instanceof Error ? error.message : String(error)}`;
    store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name, ok: false } });
  }
}

function savedThreads(): Array<{ botId: string; threadId: string }> {
  try {
    const rows: unknown = JSON.parse(readFileSync(INDEX_FILE, "utf8"));
    return Array.isArray(rows) ? rows.filter((row) => typeof row?.botId === "string" && typeof row?.threadId === "string") : [];
  } catch {
    return [];
  }
}

/** Stop: no ask of this bot starts a turn or a queue later, even after a restart. */
export function cancelQuickAsks(store: AskStore & Pick<Store, "messagesFor">, threadIds: string[]): void {
  for (const threadId of new Set(threadIds)) {
    const answered = new Set(store.messagesFor(threadId).map((row) => row.quick?.askId));
    for (const row of store.activePath(threadId)) {
      if (row.quick?.state === "asked" && !answered.has(row.id)) {
        // a stopped ask reads as handed off, so it is neither pending nor recovered
        store.patchMessage(threadId, row.id, { quick: { state: "handoff" } });
      }
    }
  }
}

// Keep the previous version’s index until all the boot reads have finished.
const lastRun = new WeakMap<object, Array<{ botId: string; threadId: string }>>();

/** The open chats plus the threads of asks still running at shutdown; no other thread can hold a recovered ask. */
export function quickAskThreads(store: Pick<Store, "bots" | "taskByThread">): Map<string, string> {
  const threads = new Map(store.bots.map((bot) => [bot.threadId, bot.id]));
  if (!lastRun.has(store)) lastRun.set(store, savedThreads());
  for (const { botId, threadId } of lastRun.get(store)!) if (store.taskByThread(botId, threadId)) threads.set(threadId, botId);
  return threads;
}

type RecoveryStore = AskStore & Pick<Store, "bots" | "taskByThread" | "activePathBack" | "loaded" | "messagesFor">;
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
    if (!recoverThread(store, botId, threadId, found ?? loadedAsks(store, threadId))) return;
    onDemand.drain();
  });
  const done = asks.then((found) => {
    for (const [threadId, botId] of threads) {
      // a send already recovered it
      if (unrecovered.delete(threadId)) recoverThread(store, botId, threadId, found.filter((ask) => ask.threadId === threadId));
    }
    if (lastRun.get(store)?.length) {
      try {
        rmSync(INDEX_FILE, { force: true });
        lastRun.delete(store);
      } catch (error) {
        console.warn(`[quick] could not clear recovered asks: ${error}`);
      }
    }
  }).finally(() => {
    for (const threadId of threads.keys()) if (recovering.get(threadId) === done) recovering.delete(threadId);
  });
  for (const threadId of threads.keys()) recovering.set(threadId, done);
  return done;
}

/** quickAsksOn's rows from a chat already in memory: an asked user line no bot line answers. */
function loadedAsks(store: Pick<Store, "messagesFor">, threadId: string): FoundAsk[] {
  const rows = store.messagesFor(threadId);
  const answered = new Set(rows.flatMap((row) => (row.role === "bot" && row.kind === "text" && row.quick?.askId ? [row.quick.askId] : [])));
  return rows.filter((row) => row.role === "user" && row.kind === "text" && row.quick?.state === "asked" && !answered.has(row.id));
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
      if (row.quick?.state === "asked" && !answered.has(row.id)) path.push(row);
    }
    if (!left) break;
  }
  for (const ask of path.toReversed()) queueAsk(store, botId, threadId, ask);
  return path.length;
}
