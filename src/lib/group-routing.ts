import type { Bot, Group, GroupDefaultResponder, Message, TeamBot } from "@/state/store-types";
import { groupLineResponders, HOST_LABELS, roomResponders, type RoomPersonTag } from "../../shared/room-routing";

import { worksInGroup } from "./group-speakers";
import { t, type Translate } from "./i18n";
import { openQuestion, type OpenedChat } from "./open-question";
import type { AcceptedSend } from "./send-accept";
import { roomHost, roomPeople, roomTeamBots } from "./team-rooms";

export function withGroupResponder(group: Group): Group {
  if (group.defaultResponder) return group;
  return { ...group, defaultResponder: { kind: group.dm ? "mentions" : "everyone" } };
}

/** Be defensive around rooms loaded while an older server is still running,
 * and around a lead removed by another client before the group patch arrives. */
export function effectiveDefaultResponder(
  group: Pick<Group, "defaultResponder">,
  members: Array<{ id: string }>,
): GroupDefaultResponder {
  const value = group.defaultResponder;
  if (value?.kind === "everyone" || value?.kind === "mentions") return value;
  if (value?.kind === "member" && members.some((member) => member.id === value.botId)) return value;
  return members[0] ? { kind: "member", botId: members[0].id } : { kind: "mentions" };
}

function defaultResponderName(group: Pick<Group, "defaultResponder">, members: Array<Pick<Bot, "id" | "name">>): string | null {
  const value = effectiveDefaultResponder(group, members);
  if (value.kind !== "member") return null;
  return members.find((member) => member.id === value.botId)?.name ?? null;
}

export function groupResponseHint(group: Pick<Group, "dm" | "defaultResponder">, members: Array<Pick<Bot, "id" | "name">>, translate: Translate = t): string {
  if (group.dm) return translate("room.hint.dm");
  const value = effectiveDefaultResponder(group, members);
  if (value.kind === "everyone") return translate("room.hint.everyone");
  if (value.kind === "mentions") return translate("room.hint.mentions");
  const name = defaultResponderName(group, members) ?? translate("room.leadBot");
  return translate("room.hint.lead", { name });
}

/** Complete composer placeholder for a room — never an English fragment glued into another phrase. */
// A textarea cannot ellipsize its placeholder, and the box stops growing at six lines.
const HINT_NAME_MAX = 40;

function hintName(name: string): string {
  const chars = Array.from(name);
  return chars.length > HINT_NAME_MAX ? `${chars.slice(0, HINT_NAME_MAX - 1).join("")}…` : name;
}

export function groupComposerHint(group: Pick<Group, "name" | "dm" | "defaultResponder" | "visitors">, members: Array<Pick<Bot, "id" | "name">>, translate: Translate = t): string {
  const name = hintName(group.name);
  if (group.dm) return translate("composer.roomDm", { name });
  if (group.visitors) return translate("composer.roomGuests");
  const value = effectiveDefaultResponder(group, members);
  if (value.kind === "everyone") return translate("composer.roomEveryone", { name });
  if (value.kind === "mentions") return translate("composer.roomMentions", { name });
  const lead = defaultResponderName(group, members) ?? translate("room.lead");
  return translate("composer.roomLead", { name, lead });
}

/** The one rule every PC routes a person's line by (shared/room-routing.ts), with this group's effective Who answers. */
export function roomRespondersForComposer<T extends { id: string; name: string; hidden?: boolean }>(
  text: string,
  members: T[],
  group: Pick<Group, "defaultResponder">,
  replyTo?: Pick<Message, "from" | "author"> | null,
  picked?: readonly string[],
  people?: readonly RoomPersonTag[],
  teamBots: readonly TeamBot[] = [],
  mentionAt?: readonly number[],
): T[] {
  const rule = effectiveDefaultResponder(group, members.filter((member) => !member.hidden));
  return roomResponders(text, [...members, ...teamBots], rule, replyTo, picked, people, mentionAt).filter((member): member is T => members.includes(member as T));
}

type GroupPresenceMember = { id: string; name: string; hidden?: boolean; busy?: boolean; workingThreadId?: string | null };
type GroupPresenceSend = Pick<AcceptedSend, "sendId" | "text" | "replyToId" | "answersCard" | "mentionIds" | "mentionAt" | "waitForRoomSpeaker">;

export function groupQuestionAsker<T extends { id: string; hidden?: boolean }>(chat: OpenedChat, members: readonly T[]): T | undefined {
  const askerId = openQuestion(chat)?.from?.botId;
  return members.find((member) => !member.hidden && member.id === askerId);
}

export function groupRoutingPeople(group: Group) {
  const hosts = group.hosted ? [roomHost(group) ?? "The host", ...HOST_LABELS].map((name) => ({ id: "host", name })) : [];
  return [...hosts, ...roomPeople(group)];
}

export function groupPresenceResponder<T extends GroupPresenceMember>(send: GroupPresenceSend | undefined, group: Group, members: T[]) {
  return groupPresencePrediction(send, group, members).responder;
}

export function groupPresencePrediction<T extends GroupPresenceMember>(
  send: GroupPresenceSend | undefined,
  group: Group,
  members: T[],
  rooms?: readonly Pick<Group, "threadId" | "busyBotId" | "replying">[],
): { responder?: T | TeamBot; waitForRoomSpeaker?: true } {
  if (!send?.text) return {};
  if (send.waitForRoomSpeaker) return { waitForRoomSpeaker: true };
  if (send.answersCard) {
    const askerId = group.messages.find((row) => row.id === send.answersCard)?.from?.botId;
    return { responder: members.find((member) => member.id === askerId && !member.hidden) };
  }
  const people = groupRoutingPeople(group);
  const teamBots = roomTeamBots(group);
  if (group.dm) return { responder: groupLineResponders(send.text, members, teamBots, people, { kind: "mentions" }, null, send.mentionIds, send.mentionAt)[0] };

  // An echoed send can close the question it is still waiting to dispatch to.
  const landed = group.messages.findIndex((row) => row.sendId === send.sendId);
  const beforeSend = landed < 0 ? group.messages : group.messages.slice(0, landed);
  const replyTo = send.replyToId ? beforeSend.find((row) => row.id === send.replyToId) : undefined;
  const asker = groupQuestionAsker({ messages: beforeSend }, members);
  // a reply outside the loaded page routes to its author on the server: only a tag can name the responder here
  const unresolved = Boolean(send.replyToId) && !replyTo;
  const rule = unresolved ? { kind: "mentions" as const } : asker ? { kind: "member" as const, botId: asker.id } : effectiveDefaultResponder(group, members);
  const responders = groupLineResponders(send.text, members, teamBots, people, rule, replyTo, send.mentionIds, send.mentionAt);
  const first = responders.find((bot) => members.some((member) => member === bot)) ?? responders[0];
  // Capture the uncertainty at send time so a private turn ending cannot change the face mid-send.
  if (rooms && responders.length > 1 && first && (
    members.some(member => member === first && member.busy && member.workingThreadId !== group.threadId) ||
    rooms.some(room => room.threadId !== group.threadId && worksInGroup(room, first.id))
  )) return { waitForRoomSpeaker: true };
  return { responder: first };
}
