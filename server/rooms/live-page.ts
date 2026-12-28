import type { DeviceListItem } from "../device-sync.ts";
import type { Message, Store } from "../store.ts";
import { roomEntry } from "./db.ts";
import { ownerSeat } from "./invites.ts";
import { joinedCode, joinedEntry, joinedKey, joinedRoom } from "./joined.ts";
import { holdsRoomLine } from "./mirror.ts";
import { isOwnerRoomCode } from "./seat-key.ts";

/** The owner's seat asks through device sync. The host checks the posted line again before serving it. */
export function roomPage(store: Pick<Store, "groups" | "findLast">, devices: () => DeviceListItem[]) {
  return (roomId: string, row: string, from?: string): { line: Message; writer: string | null } | undefined => {
    if (from) {
      const group = store.groups.find(each => each.hosted?.roomId === roomId);
      if (!group || !ownerSeat(roomId, from)) return;
      const entry = roomEntry(roomId, row);
      if (!entry || entry.unshared || entry.author.kind !== "bot" || entry.author.owner) return;
      const line = store.findLast(group.threadId, message => holdsRoomLine(message, row));
      if (line) return { line: { ...line, text: entry.text }, writer: null };
      return;
    }
    const seat = joinedKey(roomId);
    if (!seat || !isOwnerRoomCode(joinedCode(roomId)) || !joinedRoom(roomId)?.me.host) return;
    const entry = joinedEntry(roomId, row);
    if (entry?.author.kind !== "bot" || entry.author.owner) return;
    const pc = devices().find(each => !each.current && (each.relayHost === seat.relayHost || each.host === seat.relayHost));
    if (!pc) return;
    const { id, author, text, at } = entry;
    return { line: { id, role: "bot", kind: "text", at, author, text }, writer: pc.deviceId };
  };
}
