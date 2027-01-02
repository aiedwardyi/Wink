// Where team rooms fence off today's paths. Every guard reads `group.hosted`.
import type { RoomJoin } from "../../shared/visitors.ts";
import type { GroupRecord, RoomNotice, Store } from "../store.ts";
import { openLessons } from "../group-lessons.ts";
import type { OwnerAsk } from "../owner-search.ts";
import { memoryFileRaw } from "../workspace.ts";
import { askById, askedBy, ownerAsks } from "./asks.ts";
import { botShares } from "./bot-sharing.ts";
import { hostSteps, onlinePeople, teamBotsHelping, teamBotsWorking, teamHeldAsks, type RoomWorking } from "./door-streams.ts";
import { noticeText, roomById, roomEntry, roomHostSeats, roomJoins, roomPeople, type RoomPerson } from "./db.ts";
import { barredPeople } from "./invites.ts";
import { nameClash } from "./names.ts";
import { teamBots, type TeamBot } from "./team-bots.ts";
import { chainHalted } from "./turn-root.ts";

/** Why these bots can't be a team room's bots, if they can't. */
export function roomBotsRefusal(bots: ReadonlyArray<{ name: string }>, people: readonly string[] = []): string | null {
  const clash = nameClash(bots.map((bot) => bot.name), people);
  return clash ? `someone in this room is already called ${clash}` : null;
}

export const isHostedThread = (store: Pick<Store, "groupByThread">, threadId: string) => Boolean(store.groupByThread(threadId)?.hosted);

/** A turn other people share: any group, hosted or not, or a task answering a room this PC joined. */
export const sharedTurn = (store: Pick<Store, "groupByThread">, joined: ReadonlySet<string>) => (threadId: string) =>
  Boolean(store.groupByThread(threadId)) || joined.has(threadId);

/** Origin scope carried across peer-bot hops so room/guest restrictions follow the work. */
export type ForumPeerScope = "private" | "room" | "guest" | "closed";

export interface PeerForumContext {
  scope?: ForumPeerScope;
  sourceThreadId?: string;
  readOnly?: boolean;
}

export interface PeerTurnSnapshot {
  owner: "user" | "peer" | "room";
  depth: number;
  peerForum?: PeerForumContext;
}

/** Resolves whether a thread is currently running a peer turn, letting a replacement turn end an interrupted peer scope. */
export function activePeerTurn(input: {
  live?: PeerTurnSnapshot;
  pending?: PeerTurnSnapshot;
  liveInterrupted?: boolean;
  replaced?: boolean;
}): { peerTurn: boolean; peer?: PeerForumContext } {
  if (input.pending) {
    const peerTurn = input.pending.depth > 0 || input.pending.owner === "peer";
    return peerTurn ? { peerTurn: true, peer: input.pending.peerForum } : { peerTurn: false };
  }
  if (input.live && !(input.liveInterrupted && input.replaced)) {
    const peerTurn = input.live.depth > 0 || input.live.owner === "peer";
    return peerTurn ? { peerTurn: true, peer: input.live.peerForum } : { peerTurn: false };
  }
  return { peerTurn: false };
}

export type ForumToolTurn =
  | "read-only"
  | "room"
  | "skip"
  | { kind: "room"; roomThread: string; readOnly?: boolean }
  | null;

/** Unified Forum boundary check for both automatic use (hints, auto-posts, scoring) and board tools. */
export function resolveForumTurnAccess(input: {
  threadId: string;
  shared: boolean;
  guest: boolean;
  readOnly: boolean;
  peerTurn: boolean;
  peer?: PeerForumContext;
}): { blocked: boolean; toolTurn: ForumToolTurn } {
  if (input.readOnly || input.peer?.readOnly) {
    if (input.peerTurn && input.peer?.sourceThreadId && !input.shared && !input.guest) {
      return { blocked: true, toolTurn: { kind: "room", roomThread: input.peer.sourceThreadId, readOnly: true } };
    }
    return { blocked: true, toolTurn: "read-only" };
  }
  if (input.shared || input.guest) {
    return { blocked: true, toolTurn: "room" };
  }
  if (input.peerTurn || input.peer) {
    if (input.peer?.scope === "private") {
      return { blocked: false, toolTurn: null };
    }
    if (input.peer?.scope === "room" || input.peer?.scope === "guest") {
      return {
        blocked: true,
        toolTurn: input.peer.sourceThreadId ? { kind: "room", roomThread: input.peer.sourceThreadId } : "skip",
      };
    }
    // Unknown or closed peer source: fail closed and skip Forum use.
    return { blocked: true, toolTurn: "skip" };
  }
  return { blocked: false, toolTurn: null };
}

/** Scope a caller passes on through ask_bot and delegate_bot; unknown peer turns fail closed like resolveForumTurnAccess. */
export function resolveCallerForumScope(input: {
  shared: boolean;
  guest: boolean;
  peerTurn: boolean;
  peer?: PeerForumContext;
}): ForumPeerScope {
  if (input.guest) return "guest";
  if (input.shared) return "room";
  if (input.peerTurn || input.peer) {
    if (input.peer?.scope === "private" || input.peer?.scope === "room" || input.peer?.scope === "guest") {
      return input.peer.scope;
    }
    return "closed";
  }
  return "private";
}

/** Teammates steer the shared thread, so its links open only files inside the bot's folders; a shared group's older tasks keep the wider rule. */
export const linkedFilesInFolders = (group: GroupRecord | undefined, threadId: string) => Boolean(group?.hosted) && group!.threadId === threadId;

export type HostedRoomView = { missing: true } | { name: string; host?: string; people: RoomPerson[]; joins: RoomJoin[]; teamBots: TeamBot[]; online?: string[]; working?: Array<RoomWorking & { stepAt?: number }>; stoppable?: true; hostSeats?: string[]; shared?: string[]; ownerAsks?: OwnerAsk[]; lessons?: OwnerAsk[]; removed?: Array<{ id: string; name: string }>; noticeText?: string };

export function removedPeople(roomId: string, joins = roomJoins(roomId)) {
  const names = new Map(joins.map((join) => [join.personId, join.name]));
  return barredPeople(roomId).flatMap((id) => (names.has(id) ? [{ id, name: names.get(id)! }] : []));
}

/** A hosted group restored without its rooms.db rows reads as missing, never as an empty room. */
export function hostedRoomView(hosted: NonNullable<GroupRecord["hosted"]>, notice?: RoomNotice, host?: string, helping: RoomWorking[] = [], helpingAsks?: ReadonlySet<string | undefined>): HostedRoomView {
  try {
    const room = roomById(hosted.roomId);
    if (!room) return { missing: true };
    const hostSeats = roomHostSeats(room.id);
    const joins = roomJoins(room.id);
    const removed = removedPeople(room.id, joins);
    const pinned = notice && roomEntry(room.id, notice.entryId)?.text;
    const shared = [...botShares(room.id)].flatMap(([id, on]) => (on ? [id] : []));
    const asks = ownerAsks(room.id);
    const lessons = openLessons(room.id, memoryFileRaw);
    const online = onlinePeople(room.id);
    const teamWork = teamBotsWorking(room.id);
    const teamHelp = teamBotsHelping(room.id);
    const held = teamHeldAsks(room.id);
    const hostLine = (id?: string) => { const entry = id ? roomEntry(room.id, id) : null; return Boolean(entry && chainHalted(entry, { seq: entry.seq }, (above) => roomEntry(room.id, above))); };
    // a member's work without a named ask belongs to that member, never the host
    const hostHelping = helpingAsks?.size ? [...helpingAsks].some((id) => { const ask = id ? askById(id) : undefined; return !ask || askedBy(ask); }) : helping.length > 0;
    const stoppable = Boolean(hostHelping || teamWork.some((bot) => hostLine(bot.askId)) || held.some(hostLine));
    const working = [...teamWork, ...teamHelp, ...helping].map((bot) => {
      const stepAt = hostSteps.at(room.id, bot.id);
      return stepAt === undefined ? bot : { ...bot, stepAt };
    });
    return { name: room.name, ...(host ? { host } : {}), people: roomPeople(room.id), joins, teamBots: teamBots(room.id), ...(online.length ? { online } : {}), ...(working.length ? { working } : {}), ...(stoppable ? { stoppable: true as const } : {}), ...(hostSeats.length ? { hostSeats } : {}), ...(shared.length ? { shared } : {}), ...(asks.length ? { ownerAsks: asks } : {}), lessons: lessons.length ? lessons : undefined, ...(removed.length ? { removed } : {}), ...(pinned && pinned !== noticeText(pinned) ? { noticeText: pinned } : {}) };
  } catch {
    return { missing: true };
  }
}
