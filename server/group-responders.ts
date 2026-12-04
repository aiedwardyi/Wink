// Who a person's line in a group wakes, the same for a new turn and a steer into a running one.
import { HOST_LABELS } from "../shared/room-routing.ts";
import { roomAskDeps } from "./rooms/asks.ts";
import { roomPeople } from "./rooms/db.ts";
import { teamBots } from "./rooms/team-bots.ts";
import { roomResponders, type GroupDefaultResponder, type GroupRecord, type Message } from "./store.ts";

/** A shared group's owner, people and teammates' bots: a line to one wakes none of this PC's bots. */
export function groupOthers(group: Pick<GroupRecord, "hosted">): Array<{ id: string; name: string }> {
  const roomId = group.hosted?.roomId;
  return roomId ? [...[roomAskDeps().hostName(), ...HOST_LABELS].map((name) => ({ id: "host", name })), ...roomPeople(roomId), ...teamBots(roomId)] : [];
}

export function groupResponders<T extends { id: string; name: string; hidden?: boolean }>(
  group: Pick<GroupRecord, "hosted">,
  text: string,
  members: T[],
  defaultResponder: GroupDefaultResponder,
  replyTo?: Pick<Message, "from" | "author">,
  picked?: readonly string[],
): T[] {
  return roomResponders(text, members, defaultResponder, replyTo, picked, groupOthers(group));
}
