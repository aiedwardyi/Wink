// One guest link per group, on until it is ended.
import type { VisitorLinkView } from "../../shared/visitors";

import { fetchResponse, responseBody } from "./api-request";
import { hostRoomBase } from "./chat-media";
import type { MessageKey } from "./i18n";
import { inviteErrorKey, joinedRoomBase, shareErrorKey, shareGroup } from "./team-rooms";
import type { Group, Message } from "@/state/store-types";

export type GuestLinkAnswer = { link: VisitorLinkView & { hello?: Message } } | { problem: MessageKey };

async function ask(base: string, method: "GET" | "POST" | "PATCH" | "DELETE", guest = "", wanted?: { name?: string; press?: string }): Promise<GuestLinkAnswer> {
  try {
    const res = await fetchResponse(`${base}/guest-link${guest}`, { method, ...((wanted?.name || wanted?.press) && { headers: { "content-type": "application/json" }, body: JSON.stringify(wanted) }) });
    const body = await responseBody(res);
    return res.ok && Array.isArray(body?.guests) ? { link: body } : { problem: inviteErrorKey(res.status) };
  } catch {
    return { problem: "errors.request" };
  }
}

export const readGuestLink = (roomId: string, joined: boolean) => ask((joined ? joinedRoomBase : hostRoomBase)(roomId), "GET");
export const endGuestLink = (roomId: string, joined: boolean) => ask((joined ? joinedRoomBase : hostRoomBase)(roomId), "DELETE");
export const removeGuest = (roomId: string, guestId: string, joined: boolean) => ask((joined ? joinedRoomBase : hostRoomBase)(roomId), "DELETE", `/${guestId}`);

/** Copied: from now on only End ends it. */
export const keepGuestLink = (roomId: string, joined: boolean) => ask((joined ? joinedRoomBase : hostRoomBase)(roomId), "PATCH");
/** The start page's press was left behind: its PC ends the link, unless somebody copied it or came in by it. */
export const leaveGuestLink = (roomId: string, press: string) => ask(hostRoomBase(roomId), "DELETE", `/${press}`);

/** A group nobody was invited to yet is shared first, as Invite does. Whoever `left` meanwhile gets no link. */
export async function makeGuestLink(group: Group | { joined: string }, onShared: (group: Group) => void, name?: string, press?: string, left?: () => boolean): Promise<GuestLinkAnswer> {
  if ("joined" in group) return ask(joinedRoomBase(group.joined), "POST", "", { name });
  if (group.hosted) return ask(hostRoomBase(group.hosted.roomId), "POST", "", { name, press });
  const shared = await shareGroup(group.id);
  if (!("code" in shared)) return { problem: shareErrorKey(shared) };
  onShared(shared.group);
  return shared.group.hosted && !left?.() ? ask(hostRoomBase(shared.group.hosted.roomId), "POST", "", { name, press }) : { problem: "errors.request" };
}
