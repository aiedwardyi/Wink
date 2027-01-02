import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as nextTurn } from "node:timers/promises";
import { parentPort } from "node:worker_threads";

import { newestPaneLines, paneLines, type PaneLine } from "../shared/pane-note.ts";
import { linkOldLines, roomOrder } from "../shared/room-order.ts";
import { reposIn } from "./ask-prs.ts";
import type { OffscreenChat, Tail } from "./chat-tail.ts";
import { groupHitsOn, type GroupRead } from "./group-lines.ts";
import { activePathIdsOn, emptyMediaOn, idsOnPathOn, keyPlacesOn, linkPositionsOn, listRowsOn, mailboxNoteOn, mayHaveMedia, newestStampOn, notesBackOn, notesSinceOn, oldRoomAsksOn, openCredentialCardsOn, pictureIdsOn, promptRowsOn, quickAsksOn, recallHitsOn, recallPathOn, replyIdOn, roomSlotOn, rowsSinceOn, rowToMessage, searchBlockRows, searchMessagesOn, sendIdsOn, sentFileIdsOn, stepsPendingOn, threadOverOn, threadRowsOn, writeRowsOn, type FindPlace, type ListRows, type ListStep, type OpenCredentialCard, type PromptRows, type RecallBranch, type RecallHits, type RecallRead, type SearchHit, type SendIdRows } from "./message-db.ts";
import { replyTurns } from "./pick-sources.ts";
import { redactSecretsInText } from "./redact.ts";
import { workerReportTimes } from "./project-notes.ts";
import { earlierRepliesOn, pageOn, type EarlierReplies, type RoomPlace } from "./room-page.ts";
import { addSearchBlock, checkSearchIndex, indexBusy, IndexNotReady, openSearchIndex, removeSearchIndex, SearchIndex, searchIndexFile, sweepSearchIndex } from "./search-index.ts";
import type { Message } from "./store.ts";
import { storedLeaf } from "./thread-sync-path.ts";
import { isReport, reportNotes } from "./unlanded.ts";

/** In-chat find: searchMessages' arguments for one chat, `skip` as a list. */
export type FindRead = { query: string; limit: number; before?: string; place?: FindPlace; chips?: boolean; skip: string[]; forBot?: { phrase?: string; branch?: RecallBranch } };
/** A search over all chats; its reader sets `stop` once nobody waits for it. */
export type SearchRead = { query: string; limit: number; chips?: boolean; skip: string[]; stop: Int32Array<SharedArrayBuffer> };
/** Which of `ids` the path up from `head` holds; `version` is the chat's threadVersion. */
export type PathRead = { threadId: string; head: string; ids: string[]; version?: string; branch?: RecallBranch; few?: true };
/** The lines sent at one of `times` or in the minute that starts there, and what those of `turns` answered. `from` leaves older rows unread, `room` is for a chat in shared/room-order.ts's order. */
export type PickRead = { times: number[]; turns: number[]; from: number; room: boolean; attachments: string };
export type MediaPage = { messages: Message[]; cursor: number; parent?: string | null };

/** The newest `count` rows (before the rowid `before` when given), with `list` cut to the chat list's page, with `lines` also linesUpOn's from there for the page of all but the oldest of them, with `room` those of a group in its own order, with `writes` the rows that wrote files, with `notesSince` the newest reason lines of the notes since then, with `reports` its newest reports (`repos`: the notes down to the last of them that name one), with `reportTimes` when each came, with `after` a page of stored rows past that cursor (`release` ends a load's pages early), with `picks` the lines picks stand on, with `sendIds` the user rows' sendIds, with `newest` the stamp a send is clocked past, with `cap` whether it has more rows than that, with `asks` its open quick asks, with `find` a page of an in-chat find, with `recall` search_my_chats' hits, with `group` its hits in a group whose lines `file` holds, with `replyTo` the id of the bot's answer to the ask at that rowid, with `keyed` where the rows with that key stand, over all chats with `mailboxKey` the newest note saved for that delivery, with `sentFiles` the ids of the person's lines with files since then, or over all chats with `openCredentials` every unanswered key card, with `search` a search's hits, with `paths` the asked ids on each chat's path (`stop` is a search's), with `unindexed` the full blocks the search index lacks, with `index` those left once it built one, and with `fill` the keys a list lacks up to `last`. */
export type TailRead = { emptyMedia: number } | { threadId: string; earlierReplies: EarlierReplies } | { section: { body: string[]; chars: number; newest: boolean } } | { openCredentials: true } | { mailboxKey: string } | ListStep | { search: SearchRead } | { paths: PathRead[]; stop?: SearchRead["stop"] } | { unindexed: true; cleanup?: boolean; file?: string } | { index: { block: number; stamp: string } } | ({ threadId: string } & ({ media: { before: number; parent?: string } } | { count: number; before?: number; room?: RoomPlace; lines?: string | true; list?: { offscreen?: OffscreenChat } } | { writes: true } | { picks: PickRead } | { notesSince: number } | { reports: true; repos?: boolean } | { reportTimes: true } | { after: number } | { release: true } | { sendIds: true } | { newest: true } | { cap: number } | { asks: true } | { find: FindRead } | { recall: RecallRead } | { group: GroupRead; file: string } | { replyTo: number; branch?: RecallBranch } | { keyed: string } | { links: true } | { roomSlot: string } | { roomAsks: true } | { sentFiles: number } | { pictures: { since: number; after: number } } | { promptRows: number }));
export type TailRequest = TailRead & { id: number; file: string };
export type TailReply<R extends TailRead> = R extends { notesSince: number } ? PaneLine[]
  : R extends { reports: true } ? Message[]
  : R extends { reportTimes: true } ? number[]
  : R extends { emptyMedia: number } ? ReturnType<typeof emptyMediaOn>
  : R extends { section: unknown } ? { text: string }
  : R extends { picks: PickRead } ? ReturnType<typeof pickRows>
  : R extends { earlierReplies: EarlierReplies } ? ReturnType<typeof earlierRepliesOn>
  : R extends { media: unknown } ? MediaPage
  : R extends { after: number } ? Array<{ cursor: number; chars: number; message: Message }>
  : R extends { openCredentials: true } ? OpenCredentialCard[]
  : R extends { mailboxKey: string } ? { id?: string }
  : R extends { sendIds: true } ? SendIdRows
  : R extends { newest: true } ? number
  : R extends { cap: number } ? { over: boolean }
  : R extends { asks: true } ? Array<{ id: string; at: number }>
  : R extends { find: FindRead } | { search: SearchRead } ? SearchHit[]
  : R extends { paths: PathRead[] } ? string[][]
  : R extends { cleanup: true } ? { busy: boolean }
  : R extends { unindexed: true } | { index: unknown } ? number[]
  : R extends { recall: RecallRead } | { group: GroupRead } ? RecallHits
  : R extends { replyTo: number } ? { replyId?: string }
  : R extends { keyed: string } ? number[]
  : R extends { roomSlot: string } ? ReturnType<typeof roomSlotOn>
  : R extends { roomAsks: true } ? ReturnType<typeof oldRoomAsksOn>
  : R extends { links: true } ? number[]
  : R extends { pictures: unknown } ? ReturnType<typeof pictureIdsOn>
  : R extends { sentFiles: number } ? string[]
  : R extends ListStep ? ListRows
  : R extends { promptRows: number } ? { rows?: PromptRows }
  : R extends { release: true } ? true : Tail;

// one read-only handle per burst of requests, kept while a chat load reads its pages: an idle close leaves the file free to be replaced or removed
let open: { file: string; db: DatabaseSync; loads: Set<string> } | undefined;
let idle: NodeJS.Immediate | undefined;

function close(): void {
  try {
    open?.db.close();
  } catch {}
  open = undefined;
}

parentPort!.on("message", (request: TailRequest) => {
  const { id, file } = request;
  if ("sendIds" in request) return void answerSendIds(request);
  try {
    if ("section" in request) {
      // A mask can span lines. Cut only between whole lines so quoted markers survive.
      const body = redactSecretsInText(request.section.body.join("\n"));
      const { chars, newest } = request.section;
      const cut = newest ? body.lastIndexOf("\n", body.length - chars - 1) : body.indexOf("\n", chars);
      const text = cut < 0 || body.length <= chars ? body : newest ? body.slice(cut + 1) : body.slice(0, cut);
      parentPort!.postMessage({ id, value: { text } });
      return;
    }
    clearImmediate(idle);
    if ("release" in request) {
      held(request.threadId, []);
      parentPort!.postMessage({ id, value: true });
      return;
    }
    // no messages.db yet: no rows here, so the store answers and imports any legacy file
    if (!existsSync(file)) {
      close();
      if ("media" in request || "emptyMedia" in request) throw new Error("missing media database");
      parentPort!.postMessage({ id, value: "notesSince" in request || "reports" in request || "reportTimes" in request ? [] : "after" in request ? [] : "newest" in request ? 0 : "cap" in request ? { over: false } : "asks" in request ? [] : "recall" in request || "group" in request ? { hits: [], total: 0, open: false } : "pictures" in request ? { ids: [] } : "replyTo" in request || "promptRows" in request || "mailboxKey" in request ? {} : "fill" in request ? { rows: "[]", from: 0 } : "find" in request || "search" in request || "paths" in request || "unindexed" in request || "index" in request || "openCredentials" in request || "keyed" in request || "links" in request || "roomSlot" in request || "roomAsks" in request || "sentFiles" in request ? [] : { messages: [], options: [], activeLeafId: null } });
      return;
    }
    if (open?.file !== file) {
      close();
      open = { file, db: new DatabaseSync(file, { readOnly: true }), loads: new Set() };
    }
    if ("media" in request) open.loads.add(request.threadId);
    const value = "openCredentials" in request ? openCredentialCardsOn(open.db)
      : "mailboxKey" in request ? { id: mailboxNoteOn(open.db, request.mailboxKey) }
      : "emptyMedia" in request ? emptyMediaOn(open.db, request.emptyMedia)
      : "earlierReplies" in request ? earlierRepliesOn(open.db, request.threadId, request.earlierReplies)
      : "fill" in request ? listRowsOn(open.db, request)
      : "search" in request ? searchAll(open.db, file, request.search)
      : "unindexed" in request ? indexBlock(open.db, file, undefined, request.cleanup)
      : "index" in request ? indexBlock(open.db, file, request.index)
      : "paths" in request ? onPaths(open.db, file, request.paths, request.stop)
      : "notesSince" in request ? newestPaneLines(paneLines(notesSinceOn(open.db, request.threadId, request.notesSince), request.notesSince))
      : "reports" in request ? [...reportNotes(notesBackOn(open.db, request.threadId, request.repos))].filter(request.repos ? (row) => reposIn([row.text ?? ""]).length : isReport)
      : "reportTimes" in request ? workerReportTimes([...notesBackOn(open.db, request.threadId)])
      : "media" in request ? mediaPage(open.db, request.threadId, request.media.before, request.media.parent)
      : "writes" in request ? { messages: writeRowsOn(open.db, request.threadId), options: [], activeLeafId: null }
      : "picks" in request ? pickRows(open.db, request.threadId, request.picks)
      : "after" in request ? held(request.threadId, threadRowsOn(open.db, request.threadId, request.after, 1024).map(row => ({
        cursor: row.cursor, chars: row.json.length, message: rowToMessage(row),
      })))
      : "newest" in request ? newestStampOn(open.db, request.threadId)
      : "cap" in request ? { over: threadOverOn(open.db, request.threadId, request.cap) }
      : "asks" in request ? quickAsksOn(open.db, request.threadId)
      : "find" in request ? searchMessagesOn(open.db, request.find.query, request.find.limit, request.threadId, { ...request.find, skip: new Set(request.find.skip) })
      : "recall" in request ? recallHitsOn(open.db, request.threadId, request.recall)
      : "group" in request ? groupHitsOn(open.db, request.threadId, request.group)
      : "replyTo" in request ? { replyId: replyIdOn(open.db, request.threadId, request.replyTo, recallPathOn(open.db, request.threadId, request.branch)) }
      : "keyed" in request ? keyPlacesOn(open.db, request.threadId, request.keyed)
      : "roomAsks" in request ? oldRoomAsksOn(open.db, request.threadId)
      : "roomSlot" in request ? roomSlotOn(open.db, request.threadId, request.roomSlot)
      : "links" in request ? linkPositionsOn(open.db, request.threadId)
      : "pictures" in request ? pictureIdsOn(open.db, request.threadId, request.pictures.since, request.pictures.after)
      : "sentFiles" in request ? sentFileIdsOn(open.db, request.threadId, request.sentFiles)
      : "promptRows" in request ? { rows: promptRowsOn(open.db, request.threadId, request.promptRows) }
      : pageOn(open.db, request);
    parentPort!.postMessage({ id, value });
  } catch (error) {
    close();
    parentPort!.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
  if ("emptyMedia" in request) parentPort!.close();
  if (!open?.loads.size) idle = setImmediate(close);
});

/** Reads a few rows a turn, on its own handle: a long chat's take seconds on a cold disk, and what other chats ask is answered in between. */
async function answerSendIds({ id, file, threadId }: TailRequest & { threadId: string }): Promise<void> {
  const found: SendIdRows = { cursor: 0, rows: [] };
  try {
    if (existsSync(file)) {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        const read = sendIdsOn(db, threadId, 256);
        for (let page = read(0); page.cursor > found.cursor; page = read(found.cursor)) {
          found.cursor = page.cursor;
          found.rows.push(...page.rows);
          await nextTurn();
        }
      } finally {
        db.close();
      }
    }
    parentPort!.postMessage({ id, value: found });
  } catch (error) {
    parentPort!.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
}

function pickRows(db: DatabaseSync, threadId: string, { times, turns, from, room, attachments }: PickRead) {
  const sentAt = (list: number[], set = new Set(list)) => ({ role, at, actedAt = at }: Message) => role === "user" && (set.has(actedAt) || set.has(actedAt - actedAt % 60_000));
  const stored = rowsSinceOn(db, threadId, from, !turns.length);
  const rows = stored.filter(sentAt(times));
  const ids = rows.filter(sentAt(turns)).map(({ id }) => id);
  return { rows, turns: replyTurns(room ? roomOrder(linkOldLines(stored), storedLeaf(db, threadId), from > 0) : stored, ids, attachments) };
}

function searchAll(db: DatabaseSync, file: string, { query, limit, chips, skip, stop }: SearchRead): SearchHit[] {
  return withIndex(db, file, stop, (index) => searchMessagesOn(db, query, limit, undefined, {
    // the index holds a row's words as the terminal skin draws them
    chips, index: chips ? undefined : index, skip: new Set(skip), dropped: () => Atomics.load(stop, 0) === 1,
  }));
}

/** Runs `read` with the search index, and without it when there is none or its file is damaged. */
function withIndex<T>(db: DatabaseSync, file: string, stop: SearchRead["stop"], read: (index?: SearchIndex) => T): T {
  const path = searchIndexFile(file);
  if (!existsSync(path)) return read();
  let index: SearchIndex | undefined;
  try {
    index = new SearchIndex(path, db);
    return read(index);
  } catch (error) {
    if (Atomics.load(stop, 0)) throw error;
    if (error instanceof IndexNotReady) return read();
    console.warn("search index: read failed; the search scans, and the index is built again", error);
    index?.close();
    index = undefined;
    if (!indexBusy(error)) removeSearchIndex(path);
  } finally {
    index?.close();
  }
  return read();
}

let checked = false;

/** Drops the search index's changed blocks, builds the asked one, and returns the full blocks still missing. */
function indexBlock(db: DatabaseSync, file: string, asked?: { block: number; stamp: string }, cleanup = false): number[] | { busy: boolean } {
  if (!checked && !asked && !cleanup) {
    checkSearchIndex(searchIndexFile(file));
    checked = true;
  }
  const index = openSearchIndex(searchIndexFile(file));
  try {
    const missing = sweepSearchIndex(index, db);
    if (cleanup) return { busy: index.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()!.busy !== 0 };
    if (!asked) return missing;
    addSearchBlock(index, asked.block, asked.stamp, searchBlockRows(db, asked.block));
    // a row changed since the block was read took its stamp
    return sweepSearchIndex(index, db);
  } finally {
    index.close();
  }
}

// the chat walked last, so a find per keystroke walks it once
let walked: { key: string; ids: ReadonlySet<string> } | undefined;

/** A search's paths share one opening of the search index. */
function onPaths(db: DatabaseSync, file: string, paths: PathRead[], stop?: SearchRead["stop"]): string[][] {
  if (!stop) return paths.map((path) => onPath(db, path));
  return withIndex(db, file, stop, (index) => paths.map((path) => (
    Atomics.load(stop, 0) ? [] : index?.onPath(path.threadId, path.head, path.ids) ?? onPath(db, path)
  )));
}

function onPath(db: DatabaseSync, { threadId, head, ids, version, branch, few }: PathRead): string[] {
  if (few) return [...idsOnPathOn(db, threadId, head, ids)];
  if (branch && (branch.roomOrder || branch.roots?.length || !stepsPendingOn(db, threadId))) return ids.filter(recallPathOn(db, threadId, branch).holds);
  const key = JSON.stringify([threadId, head, version]);
  if (!version || walked?.key !== key) walked = { key, ids: activePathIdsOn(db, threadId, head) };
  const path = walked.ids;
  return ids.filter((id) => path.has(id));
}

/** A chat load keeps the handle while its pages come back, and closes it before its empty last page or its release is answered. */
function held<T>(threadId: string, page: T[]): T[] {
  if (page.length) open?.loads.add(threadId);
  else {
    open?.loads.delete(threadId);
    if (!open?.loads.size) close();
  }
  return page;
}

/** Walk one page backwards, keeping only possible inputs to messageRefs. */
function mediaPage(db: DatabaseSync, threadId: string, before: number, parent?: string | null): MediaPage {
  const messages: Message[] = [];
  const rows = db.prepare("SELECT rowid, json FROM messages WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT 8192");
  rows.setReturnArrays(true);
  let cursor = 0;
  for (const row of rows.iterate(threadId, before)) {
    cursor = Number(row[0]);
    const message = rowToMessage({ json: String(row[1]) });
    // A missing parent follows the preceding stored row. An explicit null ends the path.
    if (parent !== undefined && message.id !== parent) continue;
    if (mayHaveMedia(message)) messages.push(message);
    parent = message.parentId === "" ? null : message.parentId;
    if (parent === null) break;
  }
  return { messages, cursor, parent };
}
