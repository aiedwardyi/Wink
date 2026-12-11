import { BOUND_ROWS, THREAD_WINDOW_ROWS, isVersion, quoteAskId, versionFor, type ThreadFacts, type ThreadRowFacts, type ThreadWindow } from "../shared/thread-facts.ts";
import { coldLoad } from "./cold-thread.ts";
import type { Message, Store } from "./store.ts";

export async function loadBoundedThread(store: Store, threadId: string): Promise<boolean> {
  if (!store.threadOver(threadId, BOUND_ROWS)) return false;
  if (!store.loaded(threadId)) await coldLoad(store, threadId);
  if (!store.loaded(threadId)) throw new Error("Conversation history could not be loaded");
  return true;
}

export function wireFacts(
  store: Store, threadId: string, readAt: number | undefined, linear: boolean, project: (row: Message) => Message,
): ThreadFacts<Message> {
  const facts = store.factsFor(threadId, readAt, linear);
  return {
    ...facts,
    questions: facts.questions.map(project), requests: facts.requests.map(project),
    workerRows: facts.workerRows.map(project), memoryReceipts: facts.memoryReceipts.map(project),
    check: facts.check && project(facts.check),
    firstPrompt: facts.firstPrompt && project(facts.firstPrompt), lastPrompt: facts.lastPrompt && project(facts.lastPrompt),
  };
}

export function boundedWindow(
  store: Store, threadId: string, project: (row: Message) => Message,
  { limit = THREAD_WINDOW_ROWS, before, around, linear = false }: { limit?: number; before?: string; around?: string; linear?: boolean } = {},
): ThreadWindow<Message> | null {
  const all = store.messagesFor(threadId);
  const path = linear ? all : store.activePath(threadId);
  const target = before ?? around;
  const pathIndex = target ? path.findLastIndex((row) => row.id === target) : -1;
  const source = target && pathIndex < 0 ? all : path;
  const index = source === path ? pathIndex : source.findIndex((row) => row.id === target);
  if (target && index < 0) return null;
  const stop = before ? index : source.length;
  const start = around
    ? Math.max(0, Math.min(index - Math.floor((limit - 1) / 2), source.length - limit))
    : Math.max(0, stop - limit);
  const rows = source.slice(start, around ? start + limit : stop);
  return {
    messages: rows.map(project), hasMore: start > 0, olderCursor: start > 0 ? rows[0]?.id ?? null : null,
    ...rowFacts(all, source, rows, start, project),
  };
}

function rowFacts(
  all: readonly Message[], path: readonly Message[], rows: readonly Message[], start: number, project: (row: Message) => Message,
): ThreadRowFacts<Message> {
  const byParent = new Map<string | null, Message[]>();
  const quotes = new Map<string, string>();
  let previous: Message | undefined;
  for (let i = start - 1; i >= 0; i--) {
    if (path[i]!.kind === "text") { previous = path[i]; break; }
  }
  for (const row of rows) {
    if (isVersion(row)) byParent.set(row.parentId ?? null, []);
    const askId = quoteAskId(row);
    if (askId && previous?.id !== askId) quotes.set(row.id, askId);
    if (row.kind === "text") previous = row;
  }
  if (!byParent.size && !quotes.size) return {};
  if (byParent.size) for (const row of all) if (isVersion(row)) byParent.get(row.parentId ?? null)?.push(row);
  const versions: NonNullable<ThreadRowFacts<Message>["versions"]> = Object.create(null);
  for (const siblings of byParent.values()) {
    if (siblings.length < 2) continue;
    siblings.sort((a, b) => a.at - b.at);
    for (const row of rows) if ((row.parentId ?? null) === (siblings[0]!.parentId ?? null) && isVersion(row)) versions[row.id] = versionFor(siblings, row);
  }
  const askIds = new Set(quotes.values());
  const asks = new Map<string, Message>();
  if (askIds.size) for (const row of path) if (askIds.has(row.id) && !asks.has(row.id)) asks.set(row.id, row);
  const quickQuotes: NonNullable<ThreadRowFacts<Message>["quickQuotes"]> = Object.create(null);
  for (const [answer, askId] of quotes) {
    const ask = asks.get(askId);
    if (ask) quickQuotes[answer] = project(ask);
  }
  return { versions, quickQuotes };
}
