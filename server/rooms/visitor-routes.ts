// The team's side of a group's guest link, for the host's own windows: make it, copy it again, see who came in by it,
// put one out, end it. A bot never makes a way in.
import type { ServerResponse } from "node:http";

import { VISITOR_PAGE, type VisitorLinkView } from "../../shared/visitors.ts";
import { json } from "../http-helpers.ts";
import type { Store } from "../store.ts";
import { shareGroup, type ShareDeps } from "./share.ts";
import { endVisitors, openVisitorLink, putVisitorOut, visitorsOn } from "./visitor-door.ts";
import { roomVisitors, visitorLink, visitorsSince } from "./visitors.ts";

const ROUTE = /^\/api\/rooms\/([\w-]{1,64})\/guest-link(?:\/(visitor-[\w-]{1,64}))?$/;

function linkView(roomId: string, relayHost: string | null): VisitorLinkView {
  if (visitorsSince(roomId) === undefined) return { on: false, guests: [] };
  const link = visitorLink(roomId);
  const here = visitorsOn(roomId);
  return {
    on: true,
    ...(link?.open && relayHost ? { url: `https://${relayHost}${VISITOR_PAGE}#${link.id}.${link.secret}` } : {}),
    open: link?.open === true,
    ...(link ? { madeAt: link.madeAt } : {}),
    guests: roomVisitors(roomId).map(({ id, name, joinedAt, lastAt }) => ({ id, name, joinedAt, lastAt, here: here.has(id) })),
  };
}

/** A group nobody was invited to yet goes by its own id, and the first link shares it. False when the path isn't ours. */
export async function guestLinkRoute(
  res: ServerResponse, method: string, path: string, deps: ShareDeps & { store: Pick<Store, "groups">; botCaller: boolean },
): Promise<boolean> {
  const route = ROUTE.exec(path);
  if (!route) return false;
  const [, id, guest] = route as unknown as [string, string, string | undefined];
  const group = deps.store.groups.find((each) => !each.dm && (each.hosted ? each.hosted.roomId === id : each.id === id));
  if (deps.botCaller) json(res, 403, { error: "forbidden" });
  else if (!group || !(guest ? ["DELETE"] : ["GET", "POST", "DELETE"]).includes(method)) json(res, 404, { error: "not found" });
  else {
    try {
      if (method === "POST") openVisitorLink(shareGroup(deps, group.id).roomId);
      const roomId = deps.store.group(group.id)?.hosted?.roomId;
      if (roomId && method === "DELETE") {
        if (guest) putVisitorOut(roomId, guest);
        else endVisitors(roomId);
      }
      json(res, 200, roomId ? linkView(roomId, deps.relayHost()) : { on: false, guests: [] } satisfies VisitorLinkView);
    } catch (error) {
      const { status, message } = error as { status?: number; message: string };
      if (status === undefined) throw error;
      json(res, status, { error: message });
    }
  }
  return true;
}
