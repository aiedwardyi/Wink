// The host's own view of a team room: each log entry, copied into the hosted
// thread from its committed value.
import { answerLines } from "../../shared/bot-chain.ts";
import { isVisitor, VISITOR_MARK, type VisitorMark } from "../../shared/visitors.ts";
import type { GroupRecord, Message, Store } from "../store.ts";
import { roomEntries } from "../message-db.ts";
import { roomAskDeps } from "./asks.ts";
import { appendRoomEntry, botRoomText, committedRoomText, openLine, roomById, roomEntry, RoomError, roomPeople, roomsDatabase, visitorLine, type RoomEntry, type RoomEntryDraft } from "./db.ts";
import { broadcastDoorEntry } from "./door-streams.ts";
import { teamBot, teamBots } from "./team-bots.ts";
import { visitorMarks } from "./visitor-marks.ts";
import { markOldLine } from "./visitors.ts";

type MirrorStore = Pick<Store, "appendMessage" | "messagesFor" | "bot"> & Partial<Pick<Store, "loaded" | "oldFileWaits">>;

export function roomEntryRows(store: Pick<MirrorStore, "loaded" | "oldFileWaits" | "messagesFor">, threadId: string, ids: string[]) {
  return store.loaded?.(threadId) !== false || store.oldFileWaits?.(threadId) ? store.messagesFor(threadId) : roomEntries(threadId, ids);
}

export type LocalRow = Pick<Message, "text" | "replyToId" | "answersCard" | "actedAt" | "waited" | "mentionIds" | "responderIds" | "askedBy" | "askedIds" | "steered" | "pasted" | "sendSeq" | "sentAfterId" | "posted" | "council" | "toVisitor">;

export function mirrorRoomEntry(store: MirrorStore, roomId: string, threadId: string, entry: RoomEntry, sendId?: string, local: LocalRow = {}): Message {
  const { text: _text, replyToId: _replyToId, ...marks } = local;
  const target = openLine(entry).replyToId;
  const replyTo = local.replyToId ? { id: local.replyToId } : target && store.messagesFor(threadId).find((message) => holdsRoomLine(message, target));
  // no bot's reader takes a note without words for a line
  if (isVisitor(entry.author)) {
    return store.appendMessage(threadId, { role: "bot", kind: "note", noteType: "visitor", quiet: true, at: entry.at, roomEntryId: entry.id, ...(replyTo ? { replyToId: replyTo.id } : {}), ...(sendId ? { sendId } : {}) });
  }
  const bot = entry.author.kind === "bot" ? store.bot(entry.author.id) : undefined;
  return store.appendMessage(threadId, {
    role: entry.author.kind === "bot" ? "bot" : "user",
    kind: "text",
    text: local.text ?? entry.text,
    at: entry.at,
    author: entry.author,
    roomEntryId: entry.id,
    ...(entry.author.kind === "person" ? { origin: "person" } : {}),
    ...(entry.author.kind === "bot" ? { from: { botId: entry.author.id, name: entry.author.name, color: bot?.color ?? (entry.author.owner ? teamBot(roomId, entry.author.id)?.color : undefined) ?? "" } } : {}),
    ...(entry.author.kind === "bot" && entry.typed === "" ? { replySource: "partial_answer" as const } : {}),
    ...(replyTo ? { replyToId: replyTo.id } : {}),
    ...(entry.askEnd ? { askEnd: entry.askEnd } : {}),
    ...(entry.askWhy ? { askWhy: entry.askWhy } : {}),
    ...(sendId ? { sendId } : {}),
    // the host's own text keeps its local files; the room's copies of them would show twice
    ...(entry.files && (local.text === undefined ? { roomFiles: entry.files } : { roomCopies: entry.files })),
    ...marks,
    ...(entry.responderIds ? { responderIds: entry.responderIds } : {}),
  });
}

/** Fill gaps in the host's chat before a later writer can get ahead of the missing line. */
export function restoreRoomPosts(store: MirrorStore & Pick<Store, "groups" | "findLast">, queue: (group: GroupRecord, entry: RoomEntry, bots: string[]) => void): void {
  if (!store.groups.some((group) => group.hosted)) return;
  const db = roomsDatabase();
  for (const row of db.prepare("SELECT room_id, entry_id, send_id, body FROM unfinished_posts ORDER BY rowid").all()) {
    const group = store.groups.find((candidate) => candidate.hosted?.roomId === row.room_id);
    if (!group) continue;
    const entry = roomEntry(String(row.room_id), String(row.entry_id));
    if (!entry) continue;
    const { bots, local, anonymous } = JSON.parse(String(row.body));
    if (!store.findLast(group.threadId, (message) => message.roomEntryId === entry.id)) {
      mirrorRoomEntry(store, String(row.room_id), group.threadId, entry, anonymous ? undefined : String(row.send_id), local);
    }
    if (bots.length) queue(group, entry, bots);
    db.prepare("DELETE FROM unfinished_posts WHERE entry_id = ?").run(entry.id);
  }
}

export function restoreVisitorPost(store: MirrorStore, roomId: string, threadId: string, entry: RoomEntry): boolean {
  const db = roomsDatabase();
  if (!db.prepare("SELECT 1 FROM unfinished_posts WHERE entry_id = ?").get(entry.id)) return false;
  if (!roomEntryRows(store, threadId, [entry.id]).some((row) => row.roomEntryId === entry.id)) mirrorRoomEntry(store, roomId, threadId, entry);
  db.prepare("DELETE FROM unfinished_posts WHERE entry_id = ?").run(entry.id);
  return true;
}

function wordsOf(row: Message): RoomEntry | null {
  try {
    return visitorLine(row.roomEntryId ?? "");
  } catch {
    // every chat list comes by here: a broken room log must not keep the app from opening
    return null;
  }
}

/** A row as a screen shows it, a guest's with its words. Never for a prompt. */
export function screenRow(row: Message): Message {
  if (row.noteType !== "visitor") return row;
  const { noteType: _noteType, quiet: _quiet, ...place } = row;
  const line = wordsOf(row);
  return { ...place, role: "user", kind: "text", origin: "person", author: line?.author ?? { kind: "person", id: "visitor-", name: `Guest${VISITOR_MARK}` }, text: line?.text ?? "", ...(line?.files ? { roomFiles: line.files } : {}) };
}

/** screenRow with what guests reacted, for a window. A `Message` has no such field, so nothing that writes a prompt can read it. */
export function windowRow(row: Message): Message & { visitorMarks?: VisitorMark[] } {
  const shown = screenRow(row);
  if (!row.roomEntryId) return shown;
  let marks: VisitorMark[];
  try {
    marks = [...visitorMarks([row.roomEntryId, ...(row.roomParts ?? [])]).values()].flat();
  } catch {
    return shown;
  }
  // a long answer is one row here and several lines on a guest's page
  const once = marks.filter((mark, at) => marks.findIndex((each) => each.id === mark.id && each.emoji === mark.emoji) === at);
  return once.length ? { ...shown, visitorMarks: once } : shown;
}

/** The log and the host's chat live in different stores. Keep the send id and recipients with the log until both agree. */
function logPost(roomId: string, draft: RoomEntryDraft, sendId: string | undefined, bots: string[], local?: LocalRow, takeTags?: (entry: RoomEntry) => void) {
  const db = roomsDatabase();
  db.exec("BEGIN IMMEDIATE");
  try {
    const entry = appendRoomEntry(roomId, draft);
    db.prepare("INSERT INTO unfinished_posts (room_id, person_id, send_id, entry_id, body) VALUES (?, ?, ?, ?, ?)")
      .run(roomId, entry.seat ?? entry.author.id, sendId ?? entry.id, entry.id, JSON.stringify({ bots, local, anonymous: !sendId }));
    takeTags?.(entry);
    db.exec("COMMIT");
    return entry;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function writeRoomEntry(store: MirrorStore, group: GroupRecord & { hosted: { roomId: string } }, draft: RoomEntryDraft, sendId?: string, local?: LocalRow, bots?: string[], takeTags?: (entry: RoomEntry) => void) {
  const { roomId } = group.hosted;
  const pending = sendId && (!bots || draft.author.kind === "bot") && roomsDatabase().prepare("SELECT entry_id, body FROM unfinished_posts WHERE room_id = ? AND person_id = ? AND send_id = ?").get(roomId, draft.seat ?? draft.author.id, sendId);
  if (pending) {
    const entry = roomEntry(roomId, String(pending.entry_id));
    if (!entry || entry.author.kind !== draft.author.kind || entry.text !== committedRoomText(draft.author.kind, draft.text) || entry.replyToId !== draft.replyToId ||
      JSON.stringify(entry.files?.map(file => file.id)) !== JSON.stringify(draft.files?.map(file => file.id))) throw new RoomError(409, "sendId was used for another message");
    const message = roomEntryRows(store, group.threadId, [entry.id]).find(row => row.roomEntryId === entry.id) ??
      mirrorRoomEntry(store, roomId, group.threadId, entry, sendId, JSON.parse(String(pending.body)).local);
    if (!bots?.length) roomsDatabase().prepare("DELETE FROM unfinished_posts WHERE entry_id = ?").run(entry.id);
    return { entry, message };
  }
  const entry = logPost(roomId, draft, sendId, bots ?? [], local, takeTags);
  if (sendId?.startsWith("carry-")) markOldLine(group.hosted.roomId, entry.seq);
  broadcastDoorEntry(group.hosted.roomId, entry);
  const message = mirrorRoomEntry(store, group.hosted.roomId, group.threadId, entry, sendId, local);
  if (!bots?.length) roomsDatabase().prepare("DELETE FROM unfinished_posts WHERE entry_id = ?").run(entry.id);
  return { entry, message };
}

/** Whether the thread row shows this room line; a long answer is one row and several lines. */
export const holdsRoomLine = (row: Pick<Message, "roomEntryId" | "roomParts">, entryId: string) =>
  row.roomEntryId === entryId || Boolean(row.roomParts?.includes(entryId));

/** Commit a bot's words as the room's lines, each like `draft`, and link its thread row to them. `logged`: the first of them, written before a power cut left the row without its link. */
export function commitBotLines(store: Pick<Store, "patchMessage">, group: GroupRecord & { hosted: { roomId: string } }, rowId: string, text: string, draft: Omit<RoomEntryDraft, "text">, untagged = false, handoff?: string, logged: RoomEntry[] = []): RoomEntry[] {
  const { roomId } = group.hosted;
  const entries = answerLines(text, draft.author, () => {
    const { store, hostName } = roomAskDeps();
    const own = group.memberIds.flatMap((id) => store.bot(id) ?? []).filter((bot) => !bot.hidden);
    return [[...own, ...teamBots(roomId)], [hostName(), ...roomPeople(roomId).map((person) => person.name)]];
  }, untagged, handoff).map((line, at) => logged[at] ?? appendRoomEntry(roomId, { ...draft, ...line }));
  const [first, ...rest] = entries.map((entry) => entry.id);
  // before the lines: a guest's card takes its answer in, so the line never stands alone first
  store.patchMessage(group.threadId, rowId, { roomEntryId: first, ...(rest.length ? { roomParts: rest } : {}) });
  for (const entry of entries) broadcastDoorEntry(roomId, entry);
  return entries;
}

/** Commit a bot row already in a shared group's thread, linked by `roomEntryId`, never copied. */
export function linkRoomEntry(store: Pick<Store, "patchMessage">, group: GroupRecord, row: Message, turnRootId?: string, unshared = false, requestIds?: string[]): void {
  if (!group.hosted || !roomById(group.hosted.roomId) || row.roomEntryId || row.kind !== "text" || !row.from) return;
  const text = botRoomText(row.text ?? "");
  if (!text) return;
  commitBotLines(store, { ...group, hosted: group.hosted }, row.id, text, { author: { kind: "bot", id: row.from.botId, name: row.from.name }, turnRootId, unshared, requestIds });
}
