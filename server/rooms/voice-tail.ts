import type { CallRoom } from "../../shared/live-call.ts";
import { oneLineName } from "../../shared/room-routing.ts";
import { isVisitor } from "../../shared/visitors.ts";
import { estimateContextTokens } from "../context-compaction.ts";
import { recentRoomEntries, recentTeamEntries, roomById, roomPeople } from "./db.ts";
import { joinedEntries, joinedRoom, joinedTeamEntries } from "./joined.ts";
import { guestsNote } from "./visitor-prompt.ts";
import { visitorsSince } from "./visitors.ts";
import { WINDOW_ENTRIES } from "./windows.ts";

export type RoomVoiceTail = { name: string; caller: string; people: string[]; tail: string };
const ROOM_TOKENS = 2_000;

export function roomTail(room: CallRoom, host: string): RoomVoiceTail | undefined {
  const joined = room.kind === "joined" ? joinedRoom(room.id) : null;
  const hosted = room.kind === "host" ? roomById(room.id) : null;
  if (!hosted && (!joined?.state || joined.status !== "joined")) return undefined;
  const entries = hosted ? recentTeamEntries(room.id, 2_000) : joinedTeamEntries(room.id, 2_000);
  const newest = hosted ? recentRoomEntries(room.id, WINDOW_ENTRIES) : joinedEntries(room.id, WINDOW_ENTRIES);
  const guests = guestsNote(newest.some((entry) => isVisitor(entry.author)), hosted ? visitorsSince(room.id) !== undefined : joined!.state!.visitors !== undefined);
  const lines: string[] = [];
  let used = 0;
  for (const entry of entries.toReversed()) {
    const text = [entry.text, ...(entry.files ?? []).map((file) => oneLineName(file.name))].filter(Boolean).join(" ");
    const line = `${oneLineName(entry.author.name)}: ${text}`;
    const tokens = estimateContextTokens([{ text: line }]);
    if (used + tokens > ROOM_TOKENS) {
      const points = Array.from(line);
      let low = 0;
      let high = points.length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (used + estimateContextTokens([{ text: points.slice(0, middle).join("") }]) <= ROOM_TOKENS) low = middle;
        else high = middle - 1;
      }
      if (low) lines.push(points.slice(0, low).join(""));
      break;
    }
    used += tokens;
    lines.push(line);
  }
  return {
    name: oneLineName(hosted?.name ?? joined!.state!.roomName),
    caller: oneLineName(hosted ? host : joined!.me.name),
    people: (hosted ? [host, ...roomPeople(room.id).map((person) => person.name)] : [joined!.state!.host, ...joined!.state!.people.map((person) => person.name)]).map(oneLineName),
    tail: [guests, ...lines].filter(Boolean).join("\n"),
  };
}
