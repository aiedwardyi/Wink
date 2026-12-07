// Where team rooms fence off today's paths. Every guard reads `group.hosted`.
import type { GroupRecord, RoomNotice, Store } from "../store.ts";
import { onlinePeople, teamBotsWorking, type RoomWorking } from "./door-streams.ts";
import { noticeText, roomById, roomEntry, roomHostSeats, roomPeople, type RoomPerson } from "./db.ts";
import { barredPeople } from "./invites.ts";
import { nameClash } from "./names.ts";
import { roomJoins, type RoomJoin } from "./share.ts";
import { teamBots, type TeamBot } from "./team-bots.ts";

/** Why these bots can't be a team room's bots, if they can't. */
export function roomBotsRefusal(bots: ReadonlyArray<{ name: string }>, people: readonly string[] = []): string | null {
  const clash = nameClash(bots.map((bot) => bot.name), people);
  return clash ? `someone in this room is already called ${clash}` : null;
}

export const isHostedThread = (store: Pick<Store, "groupByThread">, threadId: string) => Boolean(store.groupByThread(threadId)?.hosted);

/** A turn other people share: any group, hosted or not, or a task answering a room this PC joined. */
export const sharedTurn = (store: Pick<Store, "groupByThread">, joined: ReadonlySet<string>) => (threadId: string) =>
  Boolean(store.groupByThread(threadId)) || joined.has(threadId);

/** The owner's linked files stay open on a shared group's older tasks; only the shared thread is closed. */
export const linkedFilesClosed = (group: GroupRecord | undefined, threadId: string) => Boolean(group?.hosted) && group!.threadId === threadId;

export type HostedRoomView = { missing: true } | { name: string; host?: string; people: RoomPerson[]; joins: RoomJoin[]; teamBots: TeamBot[]; online?: string[]; working?: RoomWorking[]; hostSeats?: string[]; removed?: Array<{ id: string; name: string }>; noticeText?: string };

/** A hosted group restored without its rooms.db rows reads as missing, never as an empty room. */
export function hostedRoomView(hosted: NonNullable<GroupRecord["hosted"]>, notice?: RoomNotice, host?: string): HostedRoomView {
  try {
    const room = roomById(hosted.roomId);
    if (!room) return { missing: true };
    const hostSeats = roomHostSeats(room.id);
    const joins = roomJoins(room.id).filter((entry) => !hostSeats.includes(entry.personId));
    const names = new Map(joins.map((join) => [join.personId, join.name]));
    const removed = barredPeople(room.id).flatMap((id) => (names.has(id) ? [{ id, name: names.get(id)! }] : []));
    const pinned = notice && roomEntry(room.id, notice.entryId)?.text;
    const online = onlinePeople(room.id);
    const working = teamBotsWorking(room.id);
    return { name: room.name, ...(host ? { host } : {}), people: roomPeople(room.id), joins, teamBots: teamBots(room.id), ...(online.length ? { online } : {}), ...(working.length ? { working } : {}), ...(hostSeats.length ? { hostSeats } : {}), ...(removed.length ? { removed } : {}), ...(pinned && pinned !== noticeText(pinned) ? { noticeText: pinned } : {}) };
  } catch {
    return { missing: true };
  }
}
