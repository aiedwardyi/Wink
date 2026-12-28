// Who a person's line in a group wakes, the same for a new turn and a steer into a running one.
import { groupLineResponders, HOST_LABELS } from "../shared/room-routing.ts";
import { roomAskDeps } from "./rooms/asks.ts";
import { roomPeople } from "./rooms/db.ts";
import { teamBots } from "./rooms/team-bots.ts";
import type { GroupDefaultResponder, GroupRecord, Message } from "./store.ts";

/** A shared group's owner and people, by the id a pick carries: a tag for one wakes none of this PC's bots. */
function groupPeople(group: Pick<GroupRecord, "hosted">): Array<{ id: string; name: string }> {
  const roomId = group.hosted?.roomId;
  return roomId ? [...[roomAskDeps().hostName(), ...HOST_LABELS].map((name) => ({ id: "host", name })), ...roomPeople(roomId)] : [];
}

/** A shared group's owner, people and teammates' bots: a line to one wakes none of this PC's bots. */
export function groupOthers(group: Pick<GroupRecord, "hosted">): Array<{ id: string; name: string }> {
  const roomId = group.hosted?.roomId;
  return roomId ? [...groupPeople(group), ...teamBots(roomId)] : [];
}

/** Return the local bots and record the same decision for the whole room before splitting by PC. */
export function groupResponders<T extends { id: string; name: string; hidden?: boolean }>(
  group: Pick<GroupRecord, "hosted">,
  text: string,
  members: T[],
  defaultResponder: GroupDefaultResponder,
  replyTo?: Pick<Message, "from" | "author" | "noteType">,
  picked?: readonly string[],
  host?: string,
  responderIds?: string[],
  mentionAt?: readonly number[],
): T[] {
  const roomId = group.hosted?.roomId;
  const people = [...(host ? [{ id: "host", name: host }] : []), ...groupPeople(group)];
  const targets = groupLineResponders(text, members, roomId ? teamBots(roomId) : [], people, defaultResponder, replyTo, picked, mentionAt);
  responderIds?.push(...targets.map((bot) => bot.id));
  return targets.filter((bot): bot is T => members.includes(bot as T));
}
