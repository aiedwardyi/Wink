// Boot reads of threads the store has not loaded, from their newest rows, so opening the app parses no whole transcript.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";

import { chained, type OffscreenChat, type Tail } from "./chat-tail.ts";
import type { MediaPage, PickRead, TailRead, TailReply, TailRequest } from "./cold-thread-worker.ts";
import { committedRead, idsOnPathOn, indexEmptyMedia, keyUnread, linesUpOn, messageDatabase, messageDbFile, messageTransactionEnd, noQuickAsks, noteKeys, onMessageChange, onStoredPath, pageVersion, readMessage, rowCursor, scanThreadRows, searchMessages, sentByKey, stampSearchBlock, storedHead, storedHeadOn, threadPageBeforeOn, threadVersion, unfilledRows, type FindPlace, type ListStep, type PromptRows, type RecallBranch, type RecallHits, type RecallRead, type SearchHit, type ThreadRows } from "./message-db.ts";
import { inPieces } from "./context-steps.ts";
import { paneReason, type PaneLine } from "../shared/pane-note.ts";
import { keepParents, pathRows, placed, rowKind, sortRows } from "../shared/path-rows.ts";
import { isReply } from "../src/lib/shown-message.ts";
import type { GroupRead } from "./group-lines.ts";
import { joinedDbFile } from "./rooms/joined.ts";
import { earlierRepliesOn, pageOn, roomPageOn, type RoomPlace } from "./room-page.ts";
import { fullBlocks, searchIndexFile } from "./search-index.ts";
import { startupTiming } from "./startup-timing.ts";
import type { Message, Store } from "./store.ts";
import { rowChars, stampOf } from "./thread-cache.ts";
import { saidSteps } from "./typed-values.ts";
import { committedWorkerPage } from "./worker-permissions.ts";

type Read = <R extends TailRead>(request: R) => Promise<TailReply<R>>;
type Reader = Read & { idle(): boolean };

let reader: Reader | undefined;
// Scrubbing a page of tool previews must leave the reader free to open another chat.
let loader: Read | undefined;
// its own worker: Map's scans of a long chat would hold up the chat pages queued behind them
let scans: Read | undefined;
// its own worker: a search over all chats would hold up the scans queued behind it
let searches: Read | undefined;
let builder: Read | undefined;

/** Spawns cold-thread-worker.ts: on a cold disk a 237k-row chat's tail held the thread that serves the app ~800 ms. */
function startReader(): Reader {
  const source = new URL("./cold-thread-worker.ts", import.meta.url);
  const entry = existsSync(source) ? source : new URL("./cold-thread-worker.js", import.meta.url);
  const worker = new Worker(entry, { execArgv: entry.pathname.endsWith(".ts") ? ["--experimental-strip-types"] : [] });
  const waiting = new Map<number, { resolve: (value: TailReply<TailRead>) => void; reject: (error: Error) => void }>();
  let next = 0;
  worker.on("message", (reply: { id: number; value?: TailReply<TailRead>; error?: string }) => {
    const wait = waiting.get(reply.id);
    waiting.delete(reply.id);
    if (reply.value) wait?.resolve(reply.value);
    else wait?.reject(new Error(reply.error));
  });
  // A message listener holds this thread again, so let go after it.
  worker.unref();
  const read: Read = <R extends TailRead>(request: R) => new Promise<TailReply<R>>((resolve, reject) => {
    const id = ++next;
    // SAFETY: the worker answers each request with the reply its kind names.
    waiting.set(id, { resolve: (value) => resolve(value as TailReply<R>), reject });
    try {
      worker.postMessage({ file: messageDbFile(), ...request, id } satisfies TailRequest);
    } catch (error) {
      waiting.delete(id);
      reject(error);
    }
  });
  const stopped = (error: Error) => {
    if (reader === read) reader = undefined;
    if (loader === read) loader = undefined;
    if (scans === read) scans = undefined;
    if (searches === read) searches = undefined;
    if (builder === read) builder = undefined;
    for (const wait of waiting.values()) wait.reject(error);
    waiting.clear();
  };
  worker.once("error", stopped);
  worker.once("exit", () => stopped(new Error("the cold thread reader stopped")));
  return Object.assign(read, { idle: () => !waiting.size });
}

/** A first page with the shown lines it lacks. Its oldest saved row stays first: the next page is asked for from there. */
export const openedOn = (page: Message[], lines: Message[] = []) => (lines.length ? [page[0]!, ...lines, ...page.slice(1)] : page);

const replyCounts = new WeakMap<OffscreenChat, { key: string; count: number }>();

export async function earlierReplies(threadId: string, messages: Message[], readAt: number | undefined, group?: OffscreenChat, direct?: { readThrough?: string | null; unreadFromId?: string }) {
  const before = messages[0]!.id;
  const fresh = messages.filter(row => row.kind === "text" && row.at > (readAt ?? -Infinity));
  const seen = fresh.length;
  const page = direct && { ids: messages.map(row => row.id), readThrough: direct.readThrough, unreadFromId: direct.unreadFromId };
  await committed();
  const version = pageVersion(threadId);
  const key = JSON.stringify([threadId, before, readAt, seen, messages.length, version?.file, version?.leaf]);
  const held = group && replyCounts.get(group);
  if (version && held?.key === key) return { before, readAt, count: held.count };
  const request = { before, readAt, seen, turns: fresh.filter(isReply).map(row => row.replyTurnId), pageSize: messages.length, page };
  const result = await (reader ??= startReader())({ threadId, earlierReplies: { ...request, leaf: version?.leaf } });
  if (messageDatabase().isTransaction) return result;
  const current = pageVersion(threadId);
  if (current?.file !== version?.file || current?.leaf !== version?.leaf) return earlierRepliesOn(messageDatabase(), threadId, request);
  if (version && group) replyCounts.set(group, { key, count: result.count });
  return result;
}

// One off-screen page per live chat and the last full page opened in this store.
const listed = new WeakMap<OffscreenChat | Pick<Store, "loaded">, { key: string; tail: Tail }>();

function pageKey(threadId: string, limit: number, flat: boolean | "room", chat: OffscreenChat | undefined, version: NonNullable<ReturnType<typeof pageVersion>>) {
  return JSON.stringify([threadId, limit, flat, chat?.unread, chat?.readAt, chat?.unreadFromId, version.file, version.leaf]);
}

function copyPage(page: Tail): Tail {
  const copy = (row: Message) => Object.values(row).some(value => value !== null && typeof value === "object") ? structuredClone(row) : { ...row };
  return { ...page, messages: page.messages.map(copy), ...(page.lines && { lines: page.lines.map(copy) }) };
}

/** The rows messagePage would send, or null when the store must answer (loaded, or no rows here so a legacy file imports). `flat` for a group, which shows every row: "room" in shared/room-order.ts's order. */
export async function chatListPage(
  store: Pick<Store, "loaded">,
  threadId: string,
  limit: number,
  offscreen?: OffscreenChat,
  settle = committedWorkerPage,
  flat: boolean | "room" = false,
): Promise<{ messages: Message[]; hasMore: boolean } | null> {
  if (store.loaded(threadId)) {
    if (offscreen) listed.delete(offscreen);
    return null;
  }
  // A branch switch can move the head without changing a row.
  const version = pageVersion(threadId);
  if (!version) return null;
  const key = pageKey(threadId, limit, flat, offscreen, version);
  const held = offscreen && listed.get(offscreen);
  const list = { offscreen: offscreen && { unread: offscreen.unread, readAt: offscreen.readAt } };
  const request = { threadId, count: limit + 1, ...(flat === "room" ? { room: {} } : !flat && { lines: true as const }), list };
  let tail: Tail;
  try {
    // one row past the page: offscreenLimit compares the first page row's parent with it
    tail = held && held.key === key ? copyPage(held.tail) : await (reader ??= startReader())(request);
  } catch (error) {
    console.error("cold page read failed; the store answers", threadId, error);
    return null;
  }
  // a write during the read loaded the chat, and its newest rows may not be saved yet
  if (store.loaded(threadId) || (!tail.messages.length && !tail.hasMore)) return null;
  // While a writer is still deciding, only the worker's connection sees the committed rows.
  if (held?.key !== key && !messageDatabase().isTransaction) {
    const current = pageVersion(threadId);
    if (!current) return null;
    const moved = current.file !== version.file || current.leaf !== version.leaf || list.offscreen?.readAt !== offscreen?.readAt || list.offscreen?.unread !== offscreen?.unread;
    // An edit from a different connection can keep both the last rowid and the head.
    if (moved || tail.activeLeafId !== current.leaf) tail = pageOn(messageDatabase(), { ...request, list: { offscreen } });
    const pictures = tail.messages.some(row => row.png) || tail.lines?.some(row => row.png);
    if (offscreen || (!flat && tail.hasMore)) {
      if (pictures || moved) listed.delete(offscreen ?? store);
      else listed.set(offscreen ?? store, { key, tail: copyPage(tail) });
    }
  }
  const { messages, activeLeafId, lines, hasMore = false } = tail;
  return { messages: hasMore ? settle(openedOn(messages, lines), threadId, activeLeafId) : messages, hasMore };
}

/** The page messagePage would send before `before`, or null when the store must answer (loaded, an unknown cursor, or the read failed). */
export async function coldPageBefore(store: Pick<Store, "loaded">, threadId: string, before: string, limit: number, from?: string | true | null): Promise<{ messages: Message[]; lines?: Message[]; hasMore: boolean } | null> {
  const page = await coldMessagePage(store, threadId, before, limit, from);
  return page === "missing" ? null : page;
}

/** A physical page without the chat list's older options, with the shown lines it lacks: from `from` up, or from the shown end when that is true. Only a stored transcript can rule out a cursor. */
export async function coldMessagePage(store: Pick<Store, "loaded">, threadId: string, before: string | null, limit: number, from?: string | true | null, stillOpen = () => true, chat?: OffscreenChat): Promise<{ messages: Message[]; lines?: Message[]; hasMore: boolean } | "missing" | null> {
  await committed();
  if (store.loaded(threadId)) return null;
  const version = pageVersion(threadId);
  if (!version) return null;
  if (!before && from === true) {
    for (const source of chat ? [chat, undefined] : [undefined]) {
      const held = listed.get(source ?? store);
      if (!held?.tail.hasMore || held.tail.messages.length !== limit || held.key !== pageKey(threadId, limit, false, source, version)) continue;
      const { messages, lines } = copyPage(held.tail);
      return { messages: committedWorkerPage(openedOn(messages, lines), threadId, null), hasMore: true };
    }
  }
  const cursor = before ? committedRead(db => rowCursor(threadId, before, db)) : version.cursor + 1;
  if (cursor === undefined) return "missing";
  let page: Tail;
  try {
    // one row past the page: chained gives the oldest its parent with it
    const lines = from === true ? version.leaf || committedRead(db => storedHeadOn(db, threadId)) || true : from;
    page = await (reader ??= startReader())({ threadId, before: cursor, count: limit + 1, ...(lines && { lines }) });
  } catch (error) {
    console.error("cold page read failed; the store answers", threadId, error);
    return null;
  }
  if (store.loaded(threadId)) return null;
  // Sync can edit or delete a row without loading the chat, even reusing the cursor's rowid.
  const now = messageDatabase().isTransaction ? version : pageVersion(threadId);
  const changed = now?.file !== version.file;
  const moved = from === true && now?.leaf !== version.leaf;
  if (changed) {
    const current = before ? rowCursor(threadId, before) : (now?.cursor ?? 0) + 1;
    if (current === undefined) return "missing";
    page = threadPageBeforeOn(messageDatabase(), threadId, current, limit + 1);
  }
  // A late tail keeps its physical rows after the reader has opened another chat.
  if (from && (changed || moved)) page.lines = moved && !stillOpen() ? [] : linesUpOn(messageDatabase(), threadId, from, limit, page.messages.slice(-limit));
  return shownPage(threadId, page, limit, before);
}

/** Read at the end of the import, before a live row can overtake its page. */
export async function syncedPage(threadId: string, limit: number, room: boolean) {
  const version = pageVersion(threadId);
  const count = limit + 1;
  if (!room) {
    const page = committedRead(db => pageOn(db, { threadId, count, before: (version?.cursor ?? 0) + 1, lines: true }));
    return shownPage(threadId, page, limit, null);
  }
  const page = await (reader ??= startReader())({ threadId, count, room: {} });
  return shownPage(threadId, currentRoomPage(threadId, limit, {}, version?.file, page), limit, null);
}

// A moved parent or a change of branch can bring lines outside the old page into view.
function currentRoomPage(threadId: string, limit: number, place: RoomPlace, version: string | undefined, page: Tail) {
  if (messageDatabase().isTransaction) return page;
  const current = pageVersion(threadId);
  return current?.file === version && current?.leaf === page.activeLeafId ? page : roomPageOn(messageDatabase(), threadId, limit, place);
}

function shownPage(threadId: string, page: Tail, limit: number, before: string | null) {
  const { messages, lines = [] } = chained(page, limit + 1);
  const start = Math.max(0, messages.length - limit);
  const rows = start ? messages.slice(start) : messages;
  const settle = (page: Message[]) => (start ? committedWorkerPage(page, threadId, null) : page);
  return before ? { messages: settle(rows), ...(lines.length && { lines: committedWorkerPage(lines, threadId, null) }), hasMore: start > 0 }
    : { messages: settle(openedOn(rows, lines)), hasMore: start > 0 };
}

/** coldMessagePage for a group in shared/room-order.ts's order, or the rows around one of its lines. */
export async function coldRoomPage(store: Pick<Store, "loaded" | "pathHead">, threadId: string, limit: number, place: RoomPlace): Promise<{ messages: Message[]; lines?: Message[]; hasMore: boolean } | "missing" | null> {
  await committed();
  const version = pageVersion(threadId);
  if (store.loaded(threadId) || version === undefined) return null;
  // a jump keeps the last line it found as the end until one is saved, as Store.storedWindow does
  if (place.around) store.pathHead(threadId);
  let page = await (reader ??= startReader())({ threadId, count: limit + 1, room: place }).catch((error) => {
    console.error("cold page read failed; the store answers", threadId, error);
    return null;
  });
  if (!page || store.loaded(threadId)) return null;
  const id = place.before || place.around;
  if (id && committedRead(db => rowCursor(threadId, id, db)) === undefined) return "missing";
  page = currentRoomPage(threadId, limit, place, version.file, page);
  const hasMore = Boolean(page.hasMore);
  const rows = hasMore ? page.messages.slice(1) : page.messages;
  return { messages: hasMore && !place.around ? committedWorkerPage(rows, threadId, null) : rows, hasMore };
}

// per unloaded chat, Map's reads of one version of it: each Map refresh asks again, a change to its rows or a load drops them, and the two chats read last keep theirs
type ColdReads = { version: string; writes?: Promise<Message[]>; notes?: { since: number; lines: Promise<PaneLine[]> } };
const coldReads = new Map<string, ColdReads>();
let dropOnChange: (() => void) | undefined;

function readsOf(threadId: string, version: string): ColdReads {
  dropOnChange ??= onMessageChange((changed) => coldReads.delete(changed));
  let reads = coldReads.get(threadId);
  coldReads.delete(threadId);
  if (reads?.version !== version) reads = { version };
  coldReads.set(threadId, reads);
  for (const older of coldReads.keys()) if (coldReads.size > 2) coldReads.delete(older);
  return reads;
}

// Store emits inside a sync pull's transaction, and the worker's handle reads none of its rows until it commits
async function committed(): Promise<void> {
  const ended = messageTransactionEnd();
  if (ended) await ended;
}

/** The note a mailbox delivery was saved as, read on the scan worker. */
export async function coldMailboxNote(key: string): Promise<string | undefined> {
  await committed();
  return (await (scans ??= startReader())({ mailboxKey: key })).id;
}

/** A chat's notes for its reports, read on the scan worker, or null when the store must answer. */
async function coldNotes<R extends { threadId: string } & ({ reports: true; repos?: boolean } | { reportTimes: true })>(store: Pick<Store, "loaded">, request: R): Promise<TailReply<R> | null> {
  await committed();
  if (store.loaded(request.threadId)) return null;
  try {
    return await (scans ??= startReader())(request);
  } catch (error) {
    console.error("cold report read failed; the store answers", request.threadId, error);
    return null;
  }
}

export const coldReports = (store: Pick<Store, "loaded">, threadId: string, repos = false) => coldNotes(store, { threadId, reports: true, repos });
export const coldReportTimes = (store: Pick<Store, "loaded">, threadId: string) => coldNotes(store, { threadId, reportTimes: true });

export async function coldOpenCredentialCards() {
  await committed();
  return (scans ??= startReader())({ openCredentials: true });
}

/** The rows that wrote files, or null when the store must answer (loaded, no rows here, or the read failed). */
export async function coldWriteRows(store: Pick<Store, "loaded">, threadId: string): Promise<Message[] | null> {
  await committed();
  if (store.loaded(threadId)) return null;
  const version = threadVersion(threadId);
  if (version === undefined) return null;
  const reads = readsOf(threadId, version);
  const read = reads.writes ??= (scans ??= startReader())({ threadId, writes: true }).then((tail) => tail.messages);
  let rows: Message[];
  try {
    rows = await read;
  } catch (error) {
    if (reads.writes === read) delete reads.writes;
    console.error("cold write rows read failed; the store answers", threadId, error);
    return null;
  }
  // a write during the read loaded the chat, and its newest rows may not be saved yet
  return store.loaded(threadId) ? null : rows;
}

/** The last whole read of each chat, for as long as the chat stays as it is. */
const pickReads = new Map<string, { key: string; read: Promise<TailReply<{ threadId: string; picks: PickRead }> | null> }>();

/** The lines picks stand on and what they answered, or null when the store must answer. The newest take few rows, so they never wait behind a scan. */
export async function coldPickRows(store: Pick<Store, "loaded">, threadId: string, picks: PickRead) {
  await committed();
  const version = threadVersion(threadId);
  if (store.loaded(threadId) || version === undefined) return null;
  const key = JSON.stringify([version, picks]), kept = pickReads.get(threadId);
  if (kept?.key === key) return kept.read;
  const read = (picks.from ? reader ??= startReader() : scans ??= startReader())({ threadId, picks }).catch((error: Error) => {
    console.error("cold pick rows read failed; the store answers", threadId, error);
    pickReads.delete(threadId);
    return null;
  });
  if (!picks.from) pickReads.set(threadId, { key, read });
  return read;
}

type FindOptions = { chips?: boolean; skip: ReadonlySet<string> };

export const hitKey = ({ threadId, messageId }: Pick<SearchHit, "threadId" | "messageId">) => `${threadId} ${messageId}`;

/** A worker reads the chats as they stood when it began: `live` reads a hit's row edited or removed since again, as it stands now. */
function watchHits(query: Parameters<typeof searchMessages>[0], { chips, skip }: FindOptions) {
  const changed = new Set<string>();
  const stop = onMessageChange((threadId, messageId) => changed.add(hitKey({ threadId, messageId })));
  const live = (found: SearchHit[]) => found.flatMap((hit) => (
    changed.has(hitKey(hit)) ? searchMessages(query, 1, hit.threadId, { chips, skip, ids: [hit.messageId] }) : [hit]
  ));
  return { live, stop };
}

type PathStore = Pick<Store, "loaded" | "onActivePath" | "pathHead">;

/** The hitKeys of the hits on their chat's visible branch. A chat not in memory is walked on `read`'s worker, from `head` as Store.onActivePath takes it. */
async function shownHits(store: PathStore, hits: SearchHit[], read: Read, { head, stop }: { head?: string | null; stop?: Int32Array<SharedArrayBuffer> }): Promise<Set<string>> {
  const asked = new Map<string, string[]>();
  for (const { threadId, messageId } of hits) asked.set(threadId, [...asked.get(threadId) ?? [], messageId]);
  const shown = new Set<string>();
  const add = (threadId: string, ids: Iterable<string>) => { for (const messageId of ids) shown.add(hitKey({ threadId, messageId })); };
  try {
    for (;;) {
      const paths = [];
      for (const [threadId, ids] of asked) {
        if (store.loaded(threadId)) continue;
        const from = store.pathHead(threadId, head);
        if (from) paths.push({ threadId, head: from, ids, version: threadVersion(threadId), branch: stop ? undefined : { head: from } });
        else asked.delete(threadId);
      }
      if (!paths.length) break;
      const walked = await read({ paths, stop });
      for (const [at, { threadId, head: from }] of paths.entries()) {
        // the branch can switch during the walk
        if (store.loaded(threadId) || store.pathHead(threadId, head) !== from) continue;
        add(threadId, walked[at] ?? []);
        asked.delete(threadId);
      }
    }
  } catch (error) {
    console.error("chat path read failed; the server thread reads it", [...asked.keys()], error);
  }
  for (const [threadId, ids] of asked) add(threadId, store.onActivePath(threadId, ids, head));
  return shown;
}

/** Store.earlierRequests as a chat opens: in a chat of 720k rows the walk up to one waiting card held the server thread 150 to 240 ms. */
export async function coldEarlierRequests<T>(store: Pick<Store, "earlierRequests" | "pathHead">, threadId: string, page: readonly Message[], project: (row: Message) => T): Promise<T[] | undefined> {
  await committed();
  return store.earlierRequests(threadId, page, project, async (ids) => {
    const head = store.pathHead(threadId) ?? "";
    try {
      const [walked] = await (reader ??= startReader())({ paths: [{ threadId, head, ids, few: true }] });
      if (walked) return new Set(walked);
    } catch (error) {
      console.error("approval path read failed; the server thread reads it", threadId, error);
    }
    // the branch the page shows: a switch during the walk reaches the window as its own frame
    return new Set(idsOnPathOn(messageDatabase(), threadId, head, ids));
  });
}

/** A page of searchMessages for one chat, read on the scan worker: a gigabyte chat's find held the thread that serves the app ~4 s, its jump to the first hit included. With `store`, `shown` holds the hitKeys on the visible branch, up from `head`. */
export async function findInChat(threadId: string, query: string, limit: number, options: FindOptions & { before?: string; place?: FindPlace; store?: PathStore; head?: string | null }): Promise<{ hits: SearchHit[]; more: boolean; shown: ReadonlySet<string> }> {
  await committed();
  const { store, head, chips, skip } = options;
  const { live, stop } = watchHits(query, options);
  // The first Find can use the idle page reader. A page arriving during the scan gets its own.
  const borrowed = !scans && reader?.idle() ? reader : undefined;
  if (borrowed) { scans = borrowed; reader = undefined; }
  let shown = new Set<string>();
  const found: SearchHit[] = [];
  let hits: SearchHit[] = [];
  try {
    // hits dropped by `live` leave the page short: read on from the last row scanned until it is full or the chat ends
    for (let { before, place } = options; ;) {
      const wanted = limit + 1 - hits.length;
      let page: SearchHit[];
      try {
        page = await (scans ??= startReader())({ threadId, find: { query, limit: wanted, before, place, chips, skip: [...skip] } });
      } catch (error) {
        console.error("chat find read failed; the server thread reads it", threadId, error);
        page = searchMessages(query, wanted, threadId, { before, place, chips, skip });
      }
      found.push(...page);
      hits = live(found);
      const last = page.at(-1);
      const full = () => hits.length > limit || !last || page.length < wanted;
      if (store && full()) {
        shown = await shownHits(store, hits.slice(0, limit), scans ??= startReader(), { head });
        hits = live(found);
      }
      if (full()) break;
      before = last!.messageId;
      place = { at: last!.at, row: last!.row };
    }
  } finally {
    if (borrowed && !reader && scans === borrowed && borrowed.idle()) { reader = borrowed; scans = undefined; }
    stop();
  }
  return { hits: hits.slice(0, limit), more: hits.length > limit, shown };
}

/** searchMessages over all chats and which hits are `shown`, on a worker of its own: a scan of every row held the thread that serves the app 1 to 5 s. `signal` ends it for the next one; a failed read throws, never falling back to that thread. */
export async function findInChats(store: PathStore, query: string, limit: number, options: FindOptions & { signal: AbortSignal }): Promise<{ hits: SearchHit[]; more: boolean; shown: ReadonlySet<string> }> {
  await committed();
  const { signal, chips, skip } = options;
  const dropped = new Int32Array(new SharedArrayBuffer(4));
  const drop = () => void Atomics.store(dropped, 0, 1);
  signal.addEventListener("abort", drop);
  const { live: current, stop } = watchHits({ words: query }, options);
  const live = (found: SearchHit[]) => {
    const hits = current(found);
    const exact = hits.filter((hit) => hit.matches > 0);
    return exact.length ? exact : hits;
  };
  try {
    for (;;) {
      signal.throwIfAborted();
      const read = searches ??= startReader();
      const found = await read({ search: { query, limit: limit + 1, chips, skip: [...skip], stop: dropped } });
      const shown = await shownHits(store, live(found).slice(0, limit), read, { stop: dropped });
      signal.throwIfAborted();
      const hits = live(found);
      // a full page that lost a hit meanwhile has older ones to show
      if (hits.length === found.length || found.length <= limit) return { hits: hits.slice(0, limit), more: hits.length > limit, shown };
    }
  } finally {
    stop();
    signal.removeEventListener("abort", drop);
    const file = messageDbFile();
    const sweep = sweeps.get(file);
    if (sweep) void sweep.read.then(({ busy }) => {
      if (busy && sweeps.get(file) === sweep) return sweepChangedBlocks(file);
    }).catch((error) => console.warn("search index: could not clear changed blocks", error));
    void indexChats();
  }
}

let indexing: Promise<void> | undefined;
function untilWiped() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
const sweeps = new Map<string, { read: Promise<{ busy: boolean }>; done: ReturnType<typeof untilWiped> }>();

export async function sweepChangedBlocks(file: string): Promise<void> {
  await committed();
  // A search can pin the old pages. Its last read starts the checkpoint that clears them.
  const done = sweeps.get(file)?.done ?? untilWiped();
  const read = (builder ??= startReader())({ unindexed: true, cleanup: true, file });
  sweeps.set(file, { read, done });
  void read.then(({ busy }) => {
    if (busy || sweeps.get(file)?.read !== read) return;
    sweeps.delete(file);
    done.resolve();
  }, (error) => {
    if (sweeps.get(file)?.read !== read) return;
    sweeps.delete(file);
    done.reject(error);
  });
  return done.promise;
}

/** The search reader checks the file, then stays free for searches while another worker builds the missing blocks. */
export function indexChats(): Promise<void> {
  return indexing ??= (async () => {
    await startupTiming.waitFor("bootReads");
    if (!fullBlocks(messageDatabase()) && !existsSync(searchIndexFile(messageDbFile()))) return;
    for (const block of await (searches ??= startReader())({ unindexed: true })) {
      await committed();
      const stamp = randomUUID();
      stampSearchBlock(block, stamp);
      await (builder ??= startReader())({ index: { block, stamp } });
    }
    await indexEmptyMedia(() => startReader()({ emptyMedia: WARM_ROW_CAP }));
  })()
    .catch((error) => console.warn("search index: could not build; searches scan meanwhile", error))
    .finally(() => { indexing = undefined; });
}

export const coldLinkRows = (threadId: string) => (reader ??= startReader())({ threadId, links: true });
export const coldRoomSlot = (threadId: string, roomSlot: string) => (reader ??= startReader())({ threadId, roomSlot });
export const coldRoomAsks = (threadId: string) => (reader ??= startReader())({ threadId, roomAsks: true });

/** A step of fillRowLists, read on the builder: it goes through every stored row. */
export const coldListRows = (step: ListStep) => (builder ??= startReader())(step);

export async function coldSummarySection(body: string[], chars: number, newest = false): Promise<string> {
  return (await (builder ??= startReader())({ section: { body, chars, newest } })).text;
}

/** Only the builder scans the chat. Take the current row in case it changed or went away during the scan. */
export async function* picturePages(threadId: string, since: number) {
  await committed();
  let after = 0;
  for (;;) {
    const { ids, next } = await (builder ??= startReader())({ threadId, pictures: { since, after } });
    if (ids.length) yield ids.flatMap((id) => readMessage(threadId, id) ?? []);
    if (next === undefined) return;
    after = next;
  }
}

/** sentFileIdsOn, read on the builder: it goes through every line of the chat since then. */
export const sentFileIds = (threadId: string, since: number) => (builder ??= startReader())({ threadId, sentFiles: since });

/** The newest lines that hold `query`; with a `phrase`, `query` is its noun and must stand as a word unless the line holds the phrase. */
export async function roomTextHits(threadId: string, query: string, limit: number, phrase?: string, branch?: RecallBranch): Promise<SearchHit[]> {
  await committed();
  return (scans ??= startReader())({ threadId, find: { query, limit, skip: [], forBot: { phrase, branch } } });
}

/** Which of `ids` the chat shows, asked again at each `has`: a chat that only grew keeps them, one switched to another version does not. */
export async function visibleNotes(threadId: string, ids: string[], branch?: RecallBranch): Promise<Pick<ReadonlySet<string>, "has">> {
  await committed();
  const head = branch?.head === undefined ? storedHead(threadId) : branch.head;
  if (!head) return new Set();
  const [rows] = await (scans ??= startReader())({ paths: [{ threadId, head, ids, version: threadVersion(threadId), branch }] });
  const shown = new Set(rows);
  return { has: (id) => shown.has(id) && onStoredPath(threadId, [head], head).has(head) };
}

/** search_my_chats' hits in one chat, read on the scan worker; a failed read throws, never falling back to the thread that serves the app. */
export async function recallInChat(threadId: string, read: RecallRead): Promise<RecallHits> {
  await committed();
  return (scans ??= startReader())({ threadId, recall: read });
}

/** search_my_chats' hits in one group, by its chat's id or a joined room's, read on the scan worker as recallInChat reads. */
export async function recallInGroup(id: string, group: GroupRead): Promise<RecallHits> {
  await committed();
  return (scans ??= startReader())({ threadId: id, group, file: group.joined ? joinedDbFile() : messageDbFile() });
}

/** The id of the bot's answer to the ask at rowid `row`, read on the scan worker; none when someone else spoke first or nobody answered. */
export async function replyInChat(threadId: string, row: number, branch?: RecallBranch): Promise<string | undefined> {
  await committed();
  return (await (scans ??= startReader())({ threadId, replyTo: row, branch })).replyId;
}

/** A Map row's reason from an unloaded chat, or null when the store must answer (loaded, no rows here, or the read failed). */
export async function coldPaneReason(store: Pick<Store, "loaded">, threadId: string, sessionId: string, since: number): Promise<string | undefined | null> {
  await committed();
  if (store.loaded(threadId)) return null;
  const version = threadVersion(threadId);
  if (version === undefined) return null;
  const reads = readsOf(threadId, version);
  // the lowest cutoff asked serves every later one: a clean pane's cutoff is 0, so its read decodes every note
  if (!reads.notes || reads.notes.since > since) reads.notes = { since, lines: (scans ??= startReader())({ threadId, notesSince: since }) };
  const read = reads.notes;
  let lines: PaneLine[];
  try {
    lines = await read.lines;
  } catch (error) {
    if (reads.notes === read) delete reads.notes;
    console.error("cold pane reason read failed; the store answers", threadId, error);
    return null;
  }
  // a write during the read loaded the chat, and its newest rows may not be saved yet
  return store.loaded(threadId) ? null : paneReason(lines, sessionId, since);
}

const loads = new Map<string, Promise<void>>();

/** The load coldLoad has in flight for a chat, if any. */
export function coldLoading(threadId: string): Promise<void> | undefined {
  return loads.get(threadId);
}

// per unloaded chat, its user rows' sendIds up to a rowid: Map reads them before its first frame, so a send while the chat loads dedupes by key
type SendIds = { cursor: number; ids: Map<string, string> };
const sendIdReads = new Map<string, { ids: Promise<SendIds | null>; stale: boolean }>();
let staleOnDelete: (() => void) | undefined;

/** Reads an unloaded chat's sendIds on the reader, beside the scans Map's frame waits on, while sent_lines is not whole: sentRow asks no one else after that. */
export function coldSendIds(store: Pick<Store, "loaded">, threadId: string): void {
  if (store.loaded(threadId) || sendIdReads.get(threadId)?.stale === false || !unfilledRows(messageDatabase(), "sent_lines")) return;
  // a deleted top row frees its rowid, and a row inserted there would sit behind the cursor
  staleOnDelete ??= onMessageChange((thread, _id, deleted) => {
    const read = sendIdReads.get(thread);
    if (read && deleted) read.stale = true;
  });
  const ids = committed()
    .then(() => (reader ??= startReader())({ threadId, sendIds: true }))
    .then(({ cursor, rows }) => {
      const first = new Map<string, string>();
      for (const row of rows) if (!first.has(row.sendId)) first.set(row.sendId, row.id);
      return { cursor, ids: first };
    })
    .catch((error) => {
      console.error("cold sendId read failed; a send there reads the chat", threadId, error);
      return null;
    });
  sendIdReads.delete(threadId);
  sendIdReads.set(threadId, { ids, stale: false });
  for (const older of sendIdReads.keys()) if (sendIdReads.size > 2) sendIdReads.delete(older);
}

const hasSendId = rowKind((row: Message) => row.sendId !== undefined);

/** The row a send was first accepted as: the store's when the chat is loaded, else by key, until that index is built from the chat's sendIds and the rows stored since, else from the chat once it loads off the server thread. */
export async function sentRow(store: Pick<Store, "adopt" | "loaded" | "messagesFor" | "row">, threadId: string, sendId: string): Promise<Message | undefined> {
  if (!store.loaded(threadId)) {
    // no clock or line bounds the search: a synced line can be stamped ahead, and a send goes again under a newer one
    const stored = sentByKey(threadId, sendId);
    if (stored !== undefined) return stored ?? undefined;
    coldSendIds(store, threadId);
  }
  const read = store.loaded(threadId) ? undefined : sendIdReads.get(threadId);
  const known = await read?.ids;
  if (known && !read!.stale && !store.loaded(threadId)) {
    const id = known.ids.get(sendId);
    const keyed = id === undefined ? undefined : store.row(threadId, id);
    if (keyed) return keyed;
    // a full page since the read means it is too old to finish here
    const since = scanThreadRows(threadId, known.cursor, 1024);
    if (since.messages.length < 1024) return since.messages.find((message) => message.sendId === sendId);
  }
  if (!store.loaded(threadId)) await coldLoad(store, threadId);
  return pathRows(store.messagesFor(threadId), hasSendId).find((message) => message.sendId === sendId);
}

/** sendClock's newest stamp of an unloaded chat, read on the reader; undefined when the store holds the chat and answers itself. */
export async function coldNewestStamp(store: Pick<Store, "adopt" | "loaded">, threadId: string): Promise<number | undefined> {
  if (store.loaded(threadId)) return undefined;
  try {
    await committed();
    const newest = await (reader ??= startReader())({ threadId, newest: true });
    return store.loaded(threadId) ? undefined : newest;
  } catch (error) {
    console.error("cold send clock read failed; the send waits for the chat to load", threadId, error);
    await coldLoad(store, threadId);
    return undefined;
  }
}

/** Finds a chat's rows from before row_keys by their key, once and on the scan worker. `at`: when the key was in use. */
export async function noteOlderRows(threadId: string, key: string, at: number): Promise<void> {
  if (!keyUnread(threadId, key, at)) return;
  noteKeys(threadId, key, await (scans ??= startReader())({ threadId, keyed: key }));
}

/** A chat's open quick asks as the boot reads find them, read on the reader: a send before those land recovers its own chat. */
export async function coldQuickAsks(threadId: string): Promise<Array<{ id: string; at: number }>> {
  await committed();
  if (noQuickAsks(threadId)) return [];
  return (reader ??= startReader())({ threadId, asks: true });
}

/** The first send after Map's cold read would otherwise load the whole chat at once. */
export function coldLoad(store: Pick<Store, "adopt" | "loaded">, threadId: string): Promise<void> {
  let load = loads.get(threadId);
  if (!load) {
    load = readPages(store, threadId)
      .then((read) => {
        if (!read || store.loaded(threadId)) return;
        store.adopt(threadId, read);
        coldReads.delete(threadId);
        sendIdReads.delete(threadId);
      })
      .catch((error) => console.error("cold chat load failed; the store loads it when used", threadId, error))
      .finally(() => loads.delete(threadId));
    loads.set(threadId, load);
  }
  return load;
}

const reads = new Map<string, Promise<ColdRead | undefined>>();

type ColdRead = ThreadRows & { chars: number; newest?: number };

/** One read of a chat's pages at a time, shared by a load and a look. */
function readPages(store: Pick<Store, "loaded">, threadId: string): Promise<ColdRead | undefined> {
  let read = reads.get(threadId);
  if (!read) {
    read = loadPages(store, threadId).finally(() => reads.delete(threadId));
    reads.set(threadId, read);
  }
  return read;
}

type MediaStore = Pick<Store, "activePath" | "activeLeaf" | "loaded" | "look">;
const mediaReads = new Map<string, Promise<Message[] | undefined>>();

/** Let other scans run between pages and discard a partial walk if the chat changes. */
async function scanMedia(store: MediaStore, threadId: string, head: string, version: string) {
  const read = scans ??= startReader();
  const messages: Message[] = [];
  let parent: string | undefined = head;
  let before = Number.MAX_SAFE_INTEGER;
  try {
    for (;;) {
      const page: MediaPage = await read({ threadId, media: { before, parent } });
      if (store.loaded(threadId) || reads.has(threadId) || version !== threadVersion(threadId)) return;
      messages.push(...page.messages);
      if (page.parent === null || (!page.cursor && page.parent === undefined)) return messages.reverse();
      // A parent stored after its child needs the full path walk.
      if (!page.cursor) return;
      before = page.cursor;
      parent = page.parent;
    }
  } finally {
    if (scans === read) await read({ threadId, release: true }).catch(() => {});
  }
}

export async function coldMediaPath(store: MediaStore, threadId: string): Promise<readonly Message[]> {
  const empty = messageDatabase().emptyMedia?.get(threadId);
  if (empty && empty === threadVersion(threadId)) return [];
  if (store.loaded(threadId)) return store.activePath(threadId);
  await committed();
  if (!reads.has(threadId) && !store.loaded(threadId) && (await overCap(threadId).catch(() => false))) {
    const version = threadVersion(threadId);
    const head = store.activeLeaf(threadId);
    if (head && version) {
      const key = JSON.stringify([threadId, head, version]);
      let read = mediaReads.get(key);
      if (!read) {
        read = scanMedia(store, threadId, head, version).finally(() => mediaReads.delete(key));
        mediaReads.set(key, read);
      }
      const path = await read.catch(() => undefined);
      if (path && !store.loaded(threadId) && version === threadVersion(threadId) && head === store.activeLeaf(threadId)) return path;
    }
  }
  if (!store.loaded(threadId)) {
    const read = await readPages(store, threadId).catch((error) => console.error("cold path read failed; the store reads it", threadId, error));
    // a write during the read loaded the chat
    if (read && !store.loaded(threadId)) return store.look(threadId, read);
  }
  return store.activePath(threadId);
}

async function loadPages(store: Pick<Store, "loaded">, threadId: string): Promise<ColdRead | undefined> {
  // only this handle writes rows (a peer's land through applySyncChanges), so its updates and deletes are all the pages can miss
  const changed = new Set<string>();
  // a new row takes the table's top rowid + 1, so once a page's last row is deleted an insert can land behind the cursor
  const deletedAt = new Map<string, number>();
  let deletes = 0;
  let holding = true;
  const stop = onMessageChange((thread, id, deleted) => {
    if (thread !== threadId) return;
    changed.add(id);
    if (deleted) deletedAt.set(id, ++deletes);
  });
  try {
    const messages: Message[] = [];
    // At half a million rows, growing a single map can stall other chats for 44 ms.
    const parts = Array.from({ length: 16 }, () => new Map<string, number>());
    const part = (id: string) => {
      let key = 0;
      for (let i = 0; i < id.length; i++) key = (key * 31 + id.charCodeAt(i)) % parts.length;
      return parts[key]!;
    };
    const at = {
      get: (id: string) => part(id).get(id),
      set: (id: string, index: number) => part(id).set(id, index),
      delete: (id: string) => part(id).delete(id),
    };
    // a row's index to the index of its later copy, or to itself once deleted
    const gone = new Map<number, number>();
    let chars = 0;
    // Separately parsed rows repeat their parent's id and the same tool labels thousands of times.
    const labels = new Map<string, string>();
    const shared = (text: string) => {
      const saved = labels.get(text);
      if (saved !== undefined) return saved;
      labels.set(text, text);
      return text;
    };
    const take = (message: Message) => {
      const previous = messages[messages.length - 1];
      if (previous && message.parentId === previous.id) message.parentId = previous.id;
      const tool = message.tool;
      if (tool) {
        if (tool.name) tool.name = shared(tool.name);
        if (tool.spoken) tool.spoken = shared(tool.spoken);
        if (tool.summary) tool.summary = shared(tool.summary);
        if (tool.detail?.input) tool.detail.input = shared(tool.detail.input);
      }
      if (newest !== undefined) newest = Math.max(newest, stampOf(message));
      const index = messages.push(message) - 1;
      const was = at.get(message.id);
      if (was !== undefined) {
        gone.set(was, index);
        chars -= rowChars(messages[was]!);
      }
      at.set(message.id, index);
    };
    let sorted = 0;
    let newest: number | undefined = 0;
    const pages: Array<{ after: number; asked: number; length: number; chars: number; last: string }> = [];
    let cursor = 0;
    const rewind = (from: number) => {
      const { after, length, chars: before } = pages[from]!;
      for (let index = length; index < messages.length; index++) if (at.get(messages[index]!.id) === index) at.delete(messages[index]!.id);
      for (const [was, index] of gone) {
        if (index < length) continue;
        gone.delete(was);
        if (was < length) at.set(messages[was]!.id, was);
      }
      messages.length = length;
      newest = undefined;
      sorted = length;
      pages.length = from;
      chars = before;
      cursor = after;
    };
    // The worker decodes the next page while this thread indexes the last.
    const ask = (after: number) => {
      const page = (loader ??= startReader())({ threadId, after });
      page.catch(() => {});
      return { asked: deletes, page };
    };
    let next = ask(cursor);
    for (;;) {
      const { asked, page: reading } = next;
      const page = await reading;
      if (store.loaded(threadId) || changed.size > 1024) return;
      if (page.length) {
        next = ask(page.at(-1)!.cursor);
        const length = messages.length;
        const before = chars;
        labels.clear();
        let since = performance.now();
        for (const row of page) {
          take(row.message);
          chars += row.chars;
          // the first look at the chat checks its summaries against every typed line
          if (row.message.role === "user") await inPieces(saidSteps(row.message));
          // a page of long rows is more than one turn's work
          if (performance.now() - since > 20) {
            await new Promise((resolve) => setImmediate(resolve));
            since = performance.now();
          }
        }
        sortRows(messages, sorted);
        sorted = messages.length;
        pages.push({ after: cursor, asked, length, chars: before, last: messages.at(-1)!.id });
        cursor = page.at(-1)!.cursor;
        // a page read ahead is already here, so let the server answer between pages
        await new Promise((resolve) => setImmediate(resolve));
      }
      // read again from the first page whose last row was deleted after it was asked for
      const from = pages.findIndex((read) => (deletedAt.get(read.last) ?? 0) > read.asked);
      if (from >= 0) {
        rewind(from);
        next = ask(cursor);
      } else if (!page.length) {
        holding = false;
        break;
      }
    }
    // rows added since the worker's last page
    for (let tail = scanThreadRows(threadId, cursor, 1024); tail.messages.length; tail = scanThreadRows(threadId, tail.cursor, 1024)) {
      for (const message of tail.messages) {
        take(message);
        chars += rowChars(message);
        changed.delete(message.id);
      }
    }
    sortRows(messages, sorted);
    for (const id of changed) {
      const index = at.get(id);
      if (index === undefined) continue;
      newest = undefined;
      const message = readMessage(threadId, id);
      chars += (message ? rowChars(message) : 0) - rowChars(messages[index]!);
      if (!message) {
        gone.set(index, index);
        continue;
      }
      messages[index] = message;
      placed(messages, index);
    }
    keepParents(messages, at.get);
    const activeLeafId = storedHead(threadId);
    if (activeLeafId === undefined) return;
    return { messages: gone.size ? messages.filter((_, index) => !gone.has(index)) : messages, activeLeafId, chars, newest: gone.size ? undefined : newest };
  } finally {
    stop();
    // the reader holds its handle until the last page, so a load that stops early lets it go
    if (holding) await loader?.({ threadId, release: true }).catch(() => {});
  }
}

/** Chats past this many rows keep their tail page until a write or an older page loads them: a 237k-row chat took 3 s. */
export const WARM_ROW_CAP = 5_000;

export async function coldPromptRows(threadId: string): Promise<PromptRows | undefined> {
  try {
    return (await (reader ??= startReader())({ threadId, promptRows: WARM_ROW_CAP })).rows;
  } catch (error) {
    console.error("the whole chat loads for its prompt", threadId, error);
  }
}

async function overCap(threadId: string): Promise<boolean> {
  return (await (reader ??= startReader())({ threadId, cap: WARM_ROW_CAP })).over;
}

/** Loads the chats' transcripts after the first paint, one per task and the open chat first, so a switch or send rarely waits on a load. */
export function warmChats(
  store: Pick<Store, "loaded" | "look" | "warm">,
  chats: () => ReadonlyArray<{ id: string; threadId: string }>,
  afterPaint: (start: () => Promise<void>) => void,
): (open: string) => void {
  let first: string | undefined;
  // each chat once: the thread cache may evict a warmed chat, and warming it again would never end
  const tried = new Set<string>();
  const next = () => {
    const cold = chats().filter((chat) => !store.loaded(chat.threadId) && !tried.has(chat.threadId));
    return cold.find((chat) => chat.id === first) ?? cold[0];
  };
  const settle = async (threadId: string): Promise<void> => {
    // a chat coldLoad is reading lands by itself; one that ends without landing it is warmed then
    const load = loads.get(threadId);
    if (load) return void load.then(() => settle(threadId));
    try {
      if (store.loaded(threadId) || await overCap(threadId)) return;
      const read = await readPages(store, threadId);
      // a load that shared this read lands it as a chat in use
      await loads.get(threadId);
      if (store.loaded(threadId)) return;
      if (read) store.look(threadId, read);
      else if (chats().some((chat) => chat.threadId === threadId)) store.warm(threadId);
    } catch (error) {
      // a failed thread stays cold, and loads (or fails) on its own request
      console.error("warm chats failed", threadId, error);
    }
  };
  const warm = async () => {
    for (let chat = next(); chat; chat = next()) {
      tried.add(chat.threadId);
      await new Promise((resolve) => setImmediate(resolve));
      await settle(chat.threadId);
    }
  };
  // not awaited: the warm stays out of the startup line's checks time
  afterPaint(async () => void warm());
  return (open) => { first ??= open; };
}
