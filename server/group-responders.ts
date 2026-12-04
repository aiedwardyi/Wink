// Who a person's line in a group wakes, the same for a new turn and a steer into a running one.
import { groupLineResponders } from "../shared/room-routing.ts";
import { roomAskDeps } from "./rooms/asks.ts";
import { roomPeople } from "./rooms/db.ts";
import { teamBots } from "./rooms/team-bots.ts";
import type { GroupDefaultResponder, GroupRecord, Message } from "./store.ts";

/** This PC's bots a line wakes; a shared group's people, its host and teammates' bots wake none of them. */
export function groupResponders<T extends { id: string; name: string; hidden?: boolean }>(
  group: Pick<GroupRecord, "hosted">,
  text: string,
  members: T[],
  defaultResponder: GroupDefaultResponder,
  replyTo?: Pick<Message, "from" | "author">,
  picked?: readonly string[],
): T[] {
  const roomId = group.hosted?.roomId;
  const people = roomId ? [roomAskDeps().hostName(), ...roomPeople(roomId).map((person) => person.name)] : [];
  return groupLineResponders(text, members, roomId ? teamBots(roomId) : [], people, defaultResponder, replyTo, picked).filter((bot): bot is T => members.includes(bot as T));
}
