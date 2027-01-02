// The team's side of a group's guest link. A bot never makes a way in.
import type { ServerResponse } from "node:http";

import { linkName, mayNameLink, shortLink } from "../../shared/link-name.ts";
import { LINK_TAG_TRIES, linkTag, type GuestLinkName } from "../../shared/relay-protocol.ts";
import { friendHelloId, VISITOR_PAGE, type GuestLinkAction, type VisitorLinkView } from "../../shared/visitors.ts";
import { json } from "../http-helpers.ts";
import type { Store } from "../store.ts";
import { recentRoomEntries, setPersonGuestLinks } from "./db.ts";
import type { GuestClient } from "./guest-client.ts";
import { writeRoomEntry } from "./mirror.ts";
import { shareGroup, type ShareDeps } from "./share.ts";
import { endVisitors, openVisitorLink, putVisitorOut, visitorsOn } from "./visitor-door.ts";
import { holdVisitorLink, nameVisitorLink, roomVisitors, unnameVisitorLink, unusedVisitorLink, visitorLink, visitorLinkName, visitorsSince } from "./visitors.ts";

const ROUTE = /^\/api\/(joined\/)?rooms\/([\w-]{1,64})\/guest-link(?:\/((?:visitor|press)-[\w-]{1,64}))?$/;
const GRANT = /^\/api\/rooms\/([\w-]{1,64})\/people\/([\w-]{1,64})\/guest-link$/;

/** The relay's part of short links; phone access has it. */
export interface ShortLinks {
  /** This PC's label while the relay takes short links, else null. */
  linkLabel(): string | null;
  announceLinks(): Promise<GuestLinkName[] | null>;
  linkLeads(link: GuestLinkName): boolean;
}

export interface GuestLinkDeps {
  relayHost: string | null;
  groupName: string;
  short?: ShortLinks;
}

/** Without a yes from the relay the link keeps its long address. */
async function nameLink(roomId: string, wanted: string, short: ShortLinks): Promise<void> {
  const label = short.linkLabel();
  const id = visitorLink(roomId)?.id;
  if (!label || !id) return;
  for (let turn = 0; turn < LINK_TAG_TRIES; turn++) {
    const tag = linkTag(wanted, label, turn);
    const code = nameVisitorLink(roomId, wanted, tag);
    if (!code) return;
    const leads = await short.announceLinks();
    if (leads?.some((each) => each.name === wanted && each.tag === tag)) return;
    unnameVisitorLink(wanted, code);
    if (!leads || visitorLink(roomId)?.id !== id) return;
  }
}

export async function manageGuestLink(roomId: string, action: GuestLinkAction, deps: GuestLinkDeps, value?: unknown, personId?: string, press?: string): Promise<VisitorLinkView> {
  const { groupName, short } = deps;
  if (action === "keep" || (action === "make" && visitorLink(roomId)?.open)) holdVisitorLink(roomId, press);
  else if (action === "make") {
    openVisitorLink(roomId, personId, press);
    if (short) await nameLink(roomId, typeof value === "string" && mayNameLink(value) ? value : linkName(groupName), short);
  }
  if (action === "end" || (action === "leave" && typeof value === "string" && unusedVisitorLink(roomId, value))) endVisitors(roomId);
  if (action === "remove" && typeof value === "string") putVisitorOut(roomId, value);
  return guestLinkView(roomId, deps);
}

/** `roomId` is missing for a group nobody was invited to yet. */
function guestLinkView(roomId: string | undefined, { relayHost, groupName, short }: GuestLinkDeps): VisitorLinkView {
  const link = roomId === undefined ? null : visitorLink(roomId);
  const next = !link?.open && short?.linkLabel() ? { name: linkName(groupName) } : {};
  if (roomId === undefined || visitorsSince(roomId) === undefined) return { on: false, ...next, guests: [] };
  const named = link?.open && visitorLinkName(link.id);
  const here = visitorsOn(roomId);
  return {
    on: true,
    ...(link?.open && relayHost ? { url: `https://${relayHost}${VISITOR_PAGE}#${link.id}.${link.secret}` } : {}),
    ...(named && relayHost && short?.linkLeads({ name: named.name, tag: named.code.slice(0, 2) }) ? { shortUrl: shortLink(named.name, named.code) } : {}),
    ...next,
    open: link?.open === true,
    ...(link ? { madeAt: link.madeAt } : {}),
    guests: roomVisitors(roomId).map(({ id, name, joinedAt, lastAt }) => ({ id, name, joinedAt, lastAt, here: here.has(id) })),
  };
}

const wanted = async (deps: { body?: () => Promise<unknown> }) => ((await deps.body?.()) ?? {}) as { name?: unknown; press?: unknown };

type LinkStore = Pick<Store, "groups" | "emit" | "group" | "bot" | "appendMessage" | "messagesFor" | "activeLeaf" | "row">;

function greetFriend(store: LinkStore, groupId: string, roomId: string) {
  const group = store.group(groupId);
  if (!group?.friend || group.hosted?.roomId !== roomId || group.friend.threadId !== group.threadId) return;
  const bot = store.bot(group.friend.lead);
  if (!bot || !group.memberIds.includes(bot.id)) return;
  const id = friendHelloId(roomId);
  const head = store.activeLeaf(group.threadId);
  if (head) {
    const row = store.row(group.threadId, head);
    return row?.roomEntryId === id ? row : undefined;
  }
  if (recentRoomEntries(roomId, 1).length) return;
  const text = group.friend.locale === "ko"
    ? "들어왔어요! 링크를 친구에게 보내면 여기서 다 같이 일할 수 있어요. 아니면 봇을 하나 더 불러서 팀으로 시작해요."
    : "We're in! Send the link to a friend and we all work in here together. Or add another bot and we start as a team.";
  return writeRoomEntry(store, { ...group, hosted: group.hosted }, { id, author: { kind: "bot", id: bot.id, name: bot.name }, text }).message;
}

/** A group nobody was invited to yet goes by its own id, and the first link shares it. False when the path isn't ours. */
export async function guestLinkRoute(
  res: ServerResponse, method: string, path: string, deps: ShareDeps & {
    store: LinkStore; botCaller: boolean; client?: Pick<GuestClient, "guestLink">; body?: () => Promise<unknown>; short?: ShortLinks;
  },
): Promise<boolean> {
  const grant = GRANT.exec(path);
  const route = ROUTE.exec(path);
  if (!grant && !route) return false;
  const id = (grant?.[1] ?? route?.[2])!;
  const joined = route?.[1];
  const guest = route?.[3];
  const action = method === "POST" ? "make" : method === "PATCH" ? "keep" : method === "DELETE" ? (guest?.startsWith("press-") ? "leave" : guest ? "remove" : "end") : method === "GET" ? "read" : undefined;
  const group = !joined && deps.store.groups.find((each) => !each.dm && (each.hosted ? each.hosted.roomId === id : each.id === id));
  if (deps.botCaller) json(res, 403, { error: "forbidden" });
  else if (!action || (guest && method !== "DELETE")) json(res, 404, { error: "not found" });
  else if (joined && deps.client) {
    const reply = await deps.client.guestLink(id, action, action === "make" ? (await wanted(deps)).name : guest);
    if (reply.ok) json(res, 200, reply.value);
    else json(res, reply.status, { error: reply.error });
  } else if (!group || (grant && (!group.hosted || method !== "POST"))) json(res, 404, { error: "not found" });
  else if (grant) {
    const on = ((await deps.body?.()) as { on?: unknown } | null)?.on;
    if (typeof on !== "boolean") json(res, 400, { error: "on must be true or false" });
    else if (!setPersonGuestLinks(id, grant[2]!, on)) json(res, 404, { error: "not found" });
    else {
      deps.store.emit({ type: "group", groupId: group.id });
      json(res, 200, { ok: true });
    }
  } else {
    try {
      const { name, press } = action === "make" ? await wanted(deps) : {};
      const roomId = action === "make" ? shareGroup(deps, group.id).roomId : group.hosted?.roomId;
      const link: GuestLinkDeps = { get relayHost() { return deps.relayHost(); }, groupName: group.name, short: deps.short };
      const view = roomId ? await manageGuestLink(roomId, action, link, guest ?? name, undefined, typeof press === "string" ? press : undefined) : guestLinkView(undefined, link);
      const hello = action === "make" && roomId && view.url && group.friend ? greetFriend(deps.store, group.id, roomId) : undefined;
      json(res, 200, { ...view, hello });
    } catch (error) {
      const { status, message } = error as { status?: number; message: string };
      if (status === undefined) throw error;
      json(res, status, { error: message });
    }
  }
  return true;
}
