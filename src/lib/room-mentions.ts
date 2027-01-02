import type { Bot } from "@/state/store-types";
import { EVERYONE_MENTION } from "../../shared/room-routing";
import type { JobBot } from "./group-jobs";
import type { JoinedPerson } from "./team-rooms";

export type MentionChoice = { id: string; name: string; bot?: Bot; person?: boolean; agent?: JobBot; label?: string };

export function roomMentionChoices(members: readonly Bot[], bots: readonly JobBot[], people: readonly JoinedPerson[]): MentionChoice[] {
  // Only the host's bots answer a broadcast without a tag of their own.
  const everyone = members.length || bots.some((bot) => !bot.owner);
  return [
    ...(everyone ? [EVERYONE_MENTION] : []),
    ...members.map((bot) => ({ id: bot.id, name: bot.name, bot })),
    ...bots.map((agent) => ({ id: agent.id, name: agent.name, agent })),
    ...people.map(({ id, name }) => ({ id, name, person: true })),
  ];
}
