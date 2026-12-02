// Who a person's line in a group wakes, the same for a new turn and a steer into a running one.
import { roomPeople } from "./rooms/db.ts";
import { teamBots } from "./rooms/team-bots.ts";
import { roomResponders, type GroupDefaultResponder, type GroupRecord, type Message } from "./store.ts";

/** A shared group's people and teammates' bots wake none of this PC's bots. */
export function groupResponders<T extends { id: string; name: string; hidden?: boolean }>(
  group: Pick<GroupRecord, "hosted">,
  text: string,
  members: T[],
  defaultResponder: GroupDefaultResponder,
  replyTo?: Pick<Message, "from" | "author">,
  picked?: readonly string[],
): T[] {
  const roomId = group.hosted?.roomId;
  const others = roomId ? [...roomPeople(roomId), ...teamBots(roomId)].map((each) => each.name) : [];
  return roomResponders(text, members, defaultResponder, replyTo, picked, others);
}
