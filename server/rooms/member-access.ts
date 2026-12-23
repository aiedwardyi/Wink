// Follow each recorded request back to its starter. A relay's own Auto or Ask
// setting applies only to its turn.
import { lineWakes } from "../../shared/bot-chain.ts";
import { botAccess } from "../owner-search.ts";
import { joinedCode, joinedEntries, joinedEntry, joinedWorks, sentForStarter, sentLine, type JoinedEntry, type JoinedState } from "./joined.ts";
import { isOwnerRoomCode } from "./seat-key.ts";
import { roomTurnRoot } from "./turn-root.ts";

export type ChainLine = Pick<JoinedEntry, "seq" | "id" | "seat" | "replyToId" | "turnRootId" | "requestIds" | "unshared"> & { author: { kind: string; id: string; owner?: string } };

export interface Chain<T extends ChainLine> {
  /** Shared with everyone: the bot works for any line `wrote` vouches for. */
  shared?: boolean;
  /** Whether someone still in the room, or a bot of theirs, wrote the line. */
  wrote(line: T): boolean;
  line(id: string): T | null;
  /** Who a person's or the host's line asks as, "host" for any of the host's PCs; null when the room can't tell. */
  person(line: T): string | null;
  /** A bot line's owner, named as `person` names people; null when the room can't tell. */
  owner(line: T): string | null;
  may(id: string): boolean;
  /** For the owner's 1:1: whether this owner's bots may have passed the request on. Any bot may when absent. */
  through?(owner: string): boolean;
  /** One of the host's own bots, answering under the host's switches. */
  hosted(line: T): boolean;
  /** Whether the line woke this bot. */
  woke(line: T, botId: string): boolean;
  /** Off in the host's switches: the host's bot could only read for them. */
  hostOff(id: string): boolean;
  /** The lines after `after` and before `before`, oldest first. */
  between(after: T, before: T): T[];
}

/** An empty request list records a starter without permission. */
export function chainWorks<T extends ChainLine>(line: T, chain: Chain<T>): boolean {
  const known = new Map<string, boolean>();
  const walk = (entry: T, before: number, viaHost: boolean): boolean => {
    if (entry.seq >= before) return false;
    const key = `${viaHost}\n${entry.id}`;
    if (!known.has(key)) known.set(key, step(entry, viaHost));
    return known.get(key)!;
  };
  const step = (entry: T, viaHost: boolean): boolean => {
    const bot = entry.author.kind === "bot";
    const who = bot ? chain.owner(entry) : chain.person(entry);
    if (who === null) return false;
    if (!bot) return chain.may(who) && !(viaHost && chain.hostOff(who));
    if (chain.through && !chain.through(who)) return false;
    if (entry.turnRootId && entry.replyToId) return false;
    const hosted = chain.hosted(entry);
    // Legacy replies without a recorded switch only vouch for the sender.
    if (!entry.requestIds && (!chain.may(who) || (viaHost && chain.hostOff(who)))) return false;
    // a post by itself in its owner's own turn: the host names only a line that owner wrote
    const request = !hosted && !entry.replyToId && entry.requestIds?.length === 1 ? chain.line(entry.requestIds[0]!) : null;
    const own = Boolean(request && request.author.kind !== "bot" && chain.person(request) === who);
    if (!hosted && !own && entry.requestIds && (entry.requestIds.length !== 1 || entry.requestIds[0] !== entry.replyToId)) return false;
    const asked = (entry.requestIds ?? [entry.turnRootId ?? entry.replyToId ?? ""]).map((id) => chain.line(id));
    if (!asked.length || asked.some((request) => !request || request.seq >= entry.seq)) return false;
    // a member's PC names the line that started its bot, and could name any
    if (!hosted && !own && !asked.every((request) => chain.woke(request!, entry.author.id))) return false;
    // an older host names no requests: its answer may have taken along anyone's earlier line, and its hop may have passed another bot
    const passed = (other: T) => other.author.kind === "bot" && roomTurnRoot(other, (id) => chain.line(id)) === asked[0]!.id;
    if (hosted && !entry.requestIds && (entry.replyToId || chain.between(asked[0]!, entry).some(passed))) return false;
    return asked.every((request) => walk(request!, entry.seq, viaHost || hosted));
  };
  // a line with outside words behind it needs its starter's own right
  return Boolean(chain.shared && !line.unshared && chain.wrote(line)) || walk(line, Infinity, false);
}

/** Whether a room line may make this one of this PC's bots work; `botId` is the host's id for it. */
export function memberLineWorks(roomId: string, me: string, state: JoinedState, entry: JoinedEntry, botId: string): boolean {
  const works = joinedWorks(roomId);
  const bot = { id: botId, owner: me, shared: joinedBotShared(state, botId) };
  return memberLineMay(roomId, me, state, entry, (id) => botAccess(id, bot, works.has(id)) !== "answer", bot.shared);
}

export const joinedBotShared = (state: JoinedState, botId: string) => state.teamBots?.find((bot) => bot.id === botId)?.shared;

/** Whether `may` holds for every person whose line started this one, by seat. Anyone's line will do for a `shared` bot. `ownBots`: only this PC's person's bots may have passed it on. */
export function memberLineMay(roomId: string, me: string, state: JoinedState, entry: JoinedEntry, may: (id: string) => boolean, shared?: boolean, ownBots = false): boolean {
  const seats = state.hostSeats ?? [];
  // where the same person's other PC hosts, the host's line is theirs; only their own sync brings an owner's code
  const mine = isOwnerRoomCode(joinedCode(roomId));
  const here = (id: string) => state.people.some((person) => person.id === id);
  // this PC's person, the host for one of its PCs, or someone still in the room
  const as = (id: string) => (id === me ? me : seats.includes(id) ? (here(id) ? null : "host") : here(id) ? id : null);
  // a line under this PC's names is theirs only when this PC sent it: the host can write any name
  const person = (line: JoinedEntry) => {
    const { author, seat } = line;
    if ((seat ?? author.id) === me && !sentLine(roomId, line)) return null;
    return author.kind === "host" ? (seat === undefined ? "host" : seat === me || seats.includes(seat) ? as(seat) : null)
      : (seat ?? author.id) !== author.id || (author.id !== me && seats.includes(author.id)) ? null : as(author.id);
  };
  const owner = (line: JoinedEntry, sent: (roomId: string, line: JoinedEntry) => unknown = sentForStarter) => {
    const { author } = line;
    const team = state.teamBots?.find((bot) => bot.id === author.id);
    const host = state.bots.some((bot) => bot.id === author.id);
    if (team?.owner === me && !sent(roomId, line)) return null;
    if (!team) return host && !author.owner ? "host" : null;
    return !host && author.owner === team.owner ? as(team.owner) : null;
  };
  const seatOf = (id: string) => (mine && id === "host" ? me : id);
  return chainWorks(entry, {
    shared,
    wrote: (line) => (line.author.kind === "bot" ? owner(line, sentLine) : person(line)) !== null,
    line: (id) => joinedEntry(roomId, id),
    person,
    owner: (line) => owner(line),
    may: (id) => may(seatOf(id)),
    ...(ownBots ? { through: (id) => seatOf(id) === me } : {}),
    hosted: ({ author }) => !author.owner && state.bots.some((bot) => bot.id === author.id),
    woke: (line, botId) => lineWakes(line, line.replyToId ? joinedEntry(roomId, line.replyToId) : null, [...state.bots, ...(state.teamBots ?? [])], [state.host, ...state.people.map((person) => person.name)]).some((bot) => bot.id === botId),
    hostOff: (id) => state.people.find((person) => person.id === id)?.works === false,
    between: (after, before) => joinedEntries(roomId, before.seq - after.seq - 1, before.seq).filter((line) => line.seq > after.seq),
  });
}
