import { useLayoutEffect, useMemo } from "react";
import type { Group } from "@/state/store-types";
import type { JoinedRoomDetail } from "./joined-rooms";
import { hostJobLine, type OfflineJob } from "./group-jobs";

type Room = Group | JoinedRoomDetail;
type Pending = { roomId: string; threadId?: string; seat?: string; host?: boolean; jobs: OfflineJob[] };

// The door registers the reader before it sends status. A link alone has no presence list.
export function hasRoomPresence(room: JoinedRoomDetail) {
  return room.link === "live" && Boolean(room.online?.length || room.working?.length || room.waiting?.length);
}

function pendingJobs(view: Room | null | undefined, last?: Pending) {
  if (!view) return;
  const joined = "roomId" in view ? view : undefined;
  const group = "roomId" in view ? undefined : view;
  const room = group?.room && "people" in group.room ? group.room : undefined;
  const roomId = joined?.roomId ?? group?.hosted?.roomId;
  const roster = joined?.state ?? room;
  if (!roomId || !roster || group?.dm) return;
  const working = joined?.working ?? room?.working ?? [];
  const waiting = joined?.waiting ?? [];
  if (!last && !working.length && !waiting.length) return;
  const threadId = group?.threadId;
  const seat = joined?.me.id;
  const host = joined?.me.host;
  const people = new Set(roster.people.map(person => person.id));
  if (joined && (joined.status !== "joined" || (!host && !people.has(joined.me.id)))) return;

  const online = new Set(joined?.online ?? room?.online);
  const confirmed = !joined || hasRoomPresence(joined);
  const owners = new Map(roster.teamBots?.map(bot => [bot.id, bot.owner]));
  const bots = new Set(joined?.state?.bots?.map(bot => bot.id));
  const eligible = (id: string, owner: string | undefined) => owner
    ? owner !== seat && people.has(owner) && owners.get(id) === owner
    : bots.has(id);
  const offline: OfflineJob[] = [];
  const previous = new Map<string, OfflineJob>();
  if (last && last.roomId === roomId && last.threadId === threadId && last.seat === seat && last.host === host) {
    for (const job of last.jobs) {
      if (!eligible(job.id, job.owner)) continue;
      if (!job.question) previous.set(job.id, job);
      if (!confirmed || (job.owner && !online.has(job.owner))) offline.push(job);
    }
  }
  const jobs = new Map(offline.map(job => [job.id, job]));
  if (confirmed) {
    const entry = joined?.entries.at(-1);
    const message = group?.messages.findLast((row) => hostJobLine(row, ""));
    const tail = entry ?? message;
    const through = tail?.id, heard = tail?.at;
    const round = entry?.author.kind === "bot" ? entry.turnRootId ?? entry.replyToId ?? through
      : message ? hostJobLine(message, "")?.tie ?? through : through;
    for (const id of waiting) {
      if (bots.has(id) && through) jobs.set(id, { id, through, heard, question: true });
    }
    for (const { id, since } of working) {
      const owner = owners.get(id);
      if (!eligible(id, owner)) continue;
      // Later room traffic advances the cursor, not the request this turn is answering.
      const prior = previous.get(id);
      const request = prior && prior.since === since ? prior.round ?? round : round;
      jobs.set(id, { id, owner, since, through, heard, round: request });
    }
  }
  if (jobs.size) return { pending: { roomId, threadId, seat, host, jobs: [...jobs.values()] }, offline };
}

// Outside the view, which remounts on every chat switch; an app reload still forgets it.
const remembered = new Map<string, Pending>();

export const resetOfflineJobsForTests = () => remembered.clear();

/** Remember only remote work seen in this room, independent of whether Workers is open. */
export function useOfflineJobs(view: Room | null | undefined) {
  const key = !view ? undefined : "roomId" in view ? `joined:${view.roomId}` : view.id;
  const next = useMemo(() => key ? pendingJobs(view, remembered.get(key)) : undefined, [view, key]);
  useLayoutEffect(() => {
    if (!key) return;
    if (next?.pending) remembered.set(key, next.pending);
    else remembered.delete(key);
  }, [key, next]);
  return next?.offline;
}
