// Who a person's line in a group wakes, the same for a new turn and a steer into a running one.
import { roomPeople } from "./rooms/db.ts";
import { teamBots } from "./rooms/team-bots.ts";
import { roomResponders, type GroupDefaultResponder, type GroupRecord, type Message } from "./store.ts";

/** This PC's bots a line wakes; a shared group's people and teammates' bots wake none of them. */
export function groupResponders<T extends { id: string; name: string; hidden?: boolean }>(
  group: Pick<GroupRecord, "hosted">,
  text: string,
  members: T[],
  defaultResponder: GroupDefaultResponder,
  replyTo?: Pick<Message, "from" | "author">,
  picked?: readonly string[],
  host?: string,
): T[] {
  const roomId = group.hosted?.roomId;
  const people = [...(host ? [host] : []), ...(roomId ? roomPeople(roomId).map((person) => person.name) : [])];
  const roster: Array<T | { id: string; name: string; owner: string }> = [...members, ...(roomId ? teamBots(roomId) : [])];
  return roomResponders(text, roster, defaultResponder, replyTo, picked, people).filter((bot): bot is T => members.includes(bot as T));
}
