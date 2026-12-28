// The room's copies of pictures and HTML pages. All other bot links stay names.
import { VISITOR_PICTURES, visitorPageFile } from "../../shared/visitors.ts";
import { mayLink } from "../shared-files.ts";
import type { Message } from "../store.ts";
import { roomAskDeps } from "./asks.ts";
import { roomEntry, type RoomEntry, type RoomFile } from "./db.ts";
import { holdsRoomLine } from "./mirror.ts";
import { mayRead, type Visitor } from "./visitors.ts";

const isPicture = ({ type }: RoomFile) => (VISITOR_PICTURES as readonly string[]).includes(type);

function rowsOf(roomId: string): Message[] {
  const { store } = roomAskDeps();
  const group = store.groups.find((each) => each.hosted?.roomId === roomId);
  return group ? store.messagesFor(group.threadId) : [];
}

export function pictureLines(roomId: string): string[] {
  return rowsOf(roomId).flatMap((row) => row.roomLinks && row.roomEntryId ? [row.roomEntryId, ...(row.roomParts ?? [])] : []);
}

export function shownPictures(roomId: string, entry: RoomEntry): RoomFile[] {
  if (entry.author.kind !== "bot" || !mayLink(entry.text)) return [];
  const row = rowsOf(roomId).findLast((each) => holdsRoomLine(each, entry.id));
  // The lines of a long answer share one set of links.
  const here = Object.entries(row?.roomLinks ?? {}).filter(([href, file]) => (isPicture(file) || visitorPageFile(file)) && (!row!.roomParts?.length || entry.text.includes(href)));
  return [...new Map(here.map(([, file]) => [file.id, file])).values()];
}

/** The picture with this id, while a line this guest may read shows it. */
export function shownPicture(visitor: Visitor, id: string): RoomFile | undefined {
  const { roomId } = visitor;
  return rowsOf(roomId)
    .filter((row) => Object.values(row.roomLinks ?? {}).some((file) => file.id === id))
    .flatMap((row) => [row.roomEntryId!, ...(row.roomParts ?? [])])
    .flatMap((line) => roomEntry(roomId, line) ?? [])
    .filter((entry) => mayRead(visitor, entry))
    .flatMap((entry) => shownPictures(roomId, entry))
    .find((file) => file.id === id);
}
