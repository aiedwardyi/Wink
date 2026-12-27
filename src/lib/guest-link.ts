// The guest link of a group this PC hosts: one at a time, on until it is ended.
import type { VisitorLinkView } from "../../shared/visitors";

import { fetchResponse, responseBody } from "./api-request";
import { hostRoomBase } from "./chat-media";
import type { MessageKey } from "./i18n";
import { inviteErrorKey, shareErrorKey, shareGroup } from "./team-rooms";
import type { Group } from "@/state/store-types";

export type GuestLinkAnswer = { link: VisitorLinkView } | { problem: MessageKey };

async function ask(roomId: string, method: "GET" | "POST" | "DELETE", guest = ""): Promise<GuestLinkAnswer> {
  try {
    const res = await fetchResponse(`${hostRoomBase(roomId)}/guest-link${guest}`, { method });
    const body = await responseBody(res);
    return res.ok && Array.isArray(body?.guests) ? { link: body } : { problem: inviteErrorKey(res.status) };
  } catch {
    return { problem: "errors.request" };
  }
}

export const readGuestLink = (roomId: string) => ask(roomId, "GET");
export const endGuestLink = (roomId: string) => ask(roomId, "DELETE");
export const removeGuest = (roomId: string, guestId: string) => ask(roomId, "DELETE", `/${guestId}`);

/** A group nobody was invited to yet is shared first, as Invite does. */
export async function makeGuestLink(group: Group, onShared: (group: Group) => void): Promise<GuestLinkAnswer> {
  if (group.hosted) return ask(group.hosted.roomId, "POST");
  const shared = await shareGroup(group.id);
  if (!("code" in shared)) return { problem: shareErrorKey(shared) };
  onShared(shared.group);
  return shared.group.hosted ? ask(shared.group.hosted.roomId, "POST") : { problem: "errors.request" };
}
