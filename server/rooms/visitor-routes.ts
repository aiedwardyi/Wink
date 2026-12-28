// The team's side of a group's guest link. A bot never makes a way in.
import type { ServerResponse } from "node:http";

import { GUEST_SITE, linkName, mayNameLink } from "../../shared/link-name.ts";
import { LINK_TAG_TRIES, linkTag, type GuestLinkName } from "../../shared/relay-protocol.ts";
import { VISITOR_PAGE, type GuestLinkAction, type VisitorLinkView } from "../../shared/visitors.ts";
import { json } from "../http-helpers.ts";
import type { Store } from "../store.ts";
import { setPersonGuestLinks } from "./db.ts";
import type { GuestClient } from "./guest-client.ts";
import { shareGroup, type ShareDeps } from "./share.ts";
import { endVisitors, openVisitorLink, putVisitorOut, visitorsOn } from "./visitor-door.ts";
import { nameVisitorLink, roomVisitors, unnameVisitorLink, visitorLink, visitorLinkName, visitorsSince } from "./visitors.ts";

const ROUTE = /^\/api\/(joined\/)?rooms\/([\w-]{1,64})\/guest-link(?:\/(visitor-[\w-]{1,64}))?$/;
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

export async function manageGuestLink(roomId: string, action: GuestLinkAction, deps: GuestLinkDeps, value?: unknown, personId?: string): Promise<VisitorLinkView> {
  const { groupName, short } = deps;
  if (action === "make" && !visitorLink(roomId)?.open) {
    openVisitorLink(roomId, personId);
    if (short) await nameLink(roomId, typeof value === "string" && mayNameLink(value) ? value : linkName(groupName), short);
  }
  if (action === "end") endVisitors(roomId);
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
    ...(named && relayHost && short?.linkLeads({ name: named.name, tag: named.code.slice(0, 2) }) ? { short: `${GUEST_SITE}/${named.name}#${named.code}` } : {}),
    ...next,
    open: link?.open === true,
    ...(link ? { madeAt: link.madeAt } : {}),
    guests: roomVisitors(roomId).map(({ id, name, joinedAt, lastAt }) => ({ id, name, joinedAt, lastAt, here: here.has(id) })),
  };
}

const wantedName = async (deps: { body?: () => Promise<unknown> }) => ((await deps.body?.()) as { name?: unknown } | null | undefined)?.name;

/** A group nobody was invited to yet goes by its own id, and the first link shares it. False when the path isn't ours. */
export async function guestLinkRoute(
  res: ServerResponse, method: string, path: string, deps: ShareDeps & {
    store: Pick<Store, "groups" | "emit">; botCaller: boolean; client?: Pick<GuestClient, "guestLink">; body?: () => Promise<unknown>; short?: ShortLinks;
  },
): Promise<boolean> {
  const grant = GRANT.exec(path);
  const route = ROUTE.exec(path);
  if (!grant && !route) return false;
  const id = (grant?.[1] ?? route?.[2])!;
  const joined = route?.[1];
  const guest = route?.[3];
  const action = method === "POST" ? "make" : method === "DELETE" ? (guest ? "remove" : "end") : method === "GET" ? "read" : undefined;
  const group = !joined && deps.store.groups.find((each) => !each.dm && (each.hosted ? each.hosted.roomId === id : each.id === id));
  if (deps.botCaller) json(res, 403, { error: "forbidden" });
  else if (!action || (guest && method !== "DELETE")) json(res, 404, { error: "not found" });
  else if (joined && deps.client) {
    const reply = await deps.client.guestLink(id, action, action === "make" ? await wantedName(deps) : guest);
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
      const name = action === "make" ? await wantedName(deps) : undefined;
      const roomId = action === "make" ? shareGroup(deps, group.id).roomId : group.hosted?.roomId;
      const link: GuestLinkDeps = { relayHost: deps.relayHost(), groupName: group.name, short: deps.short };
      json(res, 200, roomId ? await manageGuestLink(roomId, action, link, guest ?? name) : guestLinkView(undefined, link));
    } catch (error) {
      const { status, message } = error as { status?: number; message: string };
      if (status === undefined) throw error;
      json(res, status, { error: message });
    }
  }
  return true;
}
