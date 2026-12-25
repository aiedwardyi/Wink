// The host's own view of a team room: each log entry, copied into the hosted
// thread from its committed value.
import { answerLines } from "../../shared/bot-chain.ts";
import type { GroupRecord, Message, Store } from "../store.ts";
import { roomAskDeps } from "./asks.ts";
import { appendRoomEntry, botRoomText, roomById, roomPeople, type RoomEntry, type RoomEntryDraft } from "./db.ts";
import { broadcastDoorEntry } from "./door-streams.ts";
import { teamBot, teamBots } from "./team-bots.ts";

type MirrorStore = Pick<Store, "appendMessage" | "messagesFor" | "bot">;

export type LocalRow = Pick<Message, "text" | "replyToId" | "answersCard" | "actedAt" | "waited" | "mentionIds" | "askedBy" | "askedIds" | "steered" | "pasted" | "sendSeq" | "sentAfterId" | "posted" | "council">;

function mirrorRoomEntry(store: MirrorStore, roomId: string, threadId: string, entry: RoomEntry, sendId?: string, local: LocalRow = {}): Message {
  const { text: _text, replyToId: _replyToId, ...marks } = local;
  const replyTo = local.replyToId ? { id: local.replyToId } : entry.replyToId && store.messagesFor(threadId).find((message) => holdsRoomLine(message, entry.replyToId!));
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
    ...(replyTo ? { replyToId: replyTo.id } : {}),
    ...(entry.askEnd ? { askEnd: entry.askEnd } : {}),
    ...(entry.askWhy ? { askWhy: entry.askWhy } : {}),
    ...(sendId ? { sendId } : {}),
    // the host's own text keeps its local files; the room's copies of them would show twice
    ...(entry.files && (local.text === undefined ? { roomFiles: entry.files } : { roomCopies: entry.files })),
    ...marks,
  });
}

/** Commit one entry to the room log, then mirror that committed row, or the host's own `local` row. */
export function writeRoomEntry(store: MirrorStore, group: GroupRecord & { hosted: { roomId: string } }, draft: RoomEntryDraft, sendId?: string, local?: LocalRow) {
  const entry = appendRoomEntry(group.hosted.roomId, draft);
  broadcastDoorEntry(group.hosted.roomId, entry);
  return { entry, message: mirrorRoomEntry(store, group.hosted.roomId, group.threadId, entry, sendId, local) };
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
