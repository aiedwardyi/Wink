import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parentPort } from "node:worker_threads";

import { newestPaneLines, paneLines, type PaneLine } from "../shared/pane-note.ts";
import { groupHitsOn, type GroupRead } from "./group-lines.ts";
import { newestStampOn, notesSinceOn, openCredentialCardsOn, quickAsksOn, recallHitsOn, replyIdOn, rowToMessage, searchMessagesOn, sendIdsOn, threadPageBeforeOn, threadRowsOn, threadTailOn, writeRowsOn, type FindPlace, type OpenCredentialCard, type RecallHits, type RecallRead, type SearchHit, type SendIdRows, type ThreadRows } from "./message-db.ts";
import type { Message } from "./store.ts";

/** In-chat find: searchMessages' arguments for one chat, `skip` as a list. */
export type FindRead = { query: string; limit: number; before?: string; place?: FindPlace; chips?: boolean; skip: string[] };
export type MediaPage = { messages: Message[]; cursor: number; parent?: string | null };

/** The newest `count` rows (before the rowid `before` when given), with `writes` the rows that wrote files, with `notesSince` the newest reason lines of the notes since then, with `after` a page of stored rows past that cursor (`release` ends a load's pages early), with `sendIds` the user rows' sendIds, with `newest` the stamp a send is clocked past, with `asks` its open quick asks, with `find` a page of an in-chat find, with `recall` search_my_chats' hits, with `group` its hits in a group whose lines `file` holds, with `replyTo` the id of the bot's answer to the ask at that rowid, or with `openCredentials` every unanswered key card. */
export type TailRead = { openCredentials: true } | ({ threadId: string } & ({ media: { before: number; parent?: string } } | { count: number; before?: number } | { writes: true } | { notesSince: number } | { after: number } | { release: true } | { sendIds: true } | { newest: true } | { asks: true } | { find: FindRead } | { recall: RecallRead } | { group: GroupRead; file: string } | { replyTo: number }));
export type TailRequest = TailRead & { id: number; file: string };
export type TailReply<R extends TailRead> = R extends { notesSince: number } ? PaneLine[]
  : R extends { media: unknown } ? MediaPage
  : R extends { after: number } ? Array<{ cursor: number; json: string }>
  : R extends { openCredentials: true } ? OpenCredentialCard[]
  : R extends { sendIds: true } ? SendIdRows
  : R extends { newest: true } ? number
  : R extends { asks: true } ? Array<{ id: string; at: number }>
  : R extends { find: FindRead } ? SearchHit[]
  : R extends { recall: RecallRead } | { group: GroupRead } ? RecallHits
  : R extends { replyTo: number } ? { replyId?: string }
  : R extends { release: true } ? true : ThreadRows & { options: Message[] };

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
  clearImmediate(idle);
  try {
    if ("release" in request) {
      held(request.threadId, []);
      parentPort!.postMessage({ id, value: true });
      return;
    }
    // no messages.db yet: no rows here, so the store answers and imports any legacy file
    if (!existsSync(file)) {
      close();
      if ("media" in request) throw new Error("missing media database");
      parentPort!.postMessage({ id, value: "notesSince" in request ? [] : "after" in request ? [] : "sendIds" in request ? { cursor: 0, rows: [] } : "newest" in request ? 0 : "asks" in request ? [] : "recall" in request || "group" in request ? { hits: [], total: 0, open: false } : "replyTo" in request ? {} : "find" in request || "openCredentials" in request ? [] : { messages: [], options: [], activeLeafId: null } });
      return;
    }
    if (open?.file !== file) {
      close();
      open = { file, db: new DatabaseSync(file, { readOnly: true }), loads: new Set() };
    }
    if ("media" in request) open.loads.add(request.threadId);
    const value = "openCredentials" in request ? openCredentialCardsOn(open.db)
      : "notesSince" in request ? newestPaneLines(paneLines(notesSinceOn(open.db, request.threadId, request.notesSince), request.notesSince))
      : "media" in request ? mediaPage(open.db, request.threadId, request.media.before, request.media.parent)
      : "writes" in request ? { messages: writeRowsOn(open.db, request.threadId), options: [], activeLeafId: null }
      : "after" in request ? held(request.threadId, threadRowsOn(open.db, request.threadId, request.after, 1024))
      : "sendIds" in request ? sendIdsOn(open.db, request.threadId)
      : "newest" in request ? newestStampOn(open.db, request.threadId)
      : "asks" in request ? quickAsksOn(open.db, request.threadId)
      : "find" in request ? searchMessagesOn(open.db, request.find.query, request.find.limit, request.threadId, { before: request.find.before, place: request.find.place, chips: request.find.chips, skip: new Set(request.find.skip) })
      : "recall" in request ? recallHitsOn(open.db, request.threadId, request.recall)
      : "group" in request ? groupHitsOn(open.db, request.threadId, request.group)
      : "replyTo" in request ? { replyId: replyIdOn(open.db, request.threadId, request.replyTo) }
      : request.before !== undefined ? threadPageBeforeOn(open.db, request.threadId, request.before, request.count) : threadTailOn(open.db, request.threadId, request.count);
    parentPort!.postMessage({ id, value });
  } catch (error) {
    close();
    parentPort!.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
  if (!open?.loads.size) idle = setImmediate(close);
});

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
    const linked = message.kind === "text" && (message.role === "user"
      ? message.text?.includes("<attached-")
      : message.pictures || message.text?.includes("]"));
    if (message.image || message.roomFiles || linked) messages.push(message);
    parent = message.parentId === "" ? null : message.parentId;
    if (parent === null) break;
  }
  return { messages, cursor, parent };
}
