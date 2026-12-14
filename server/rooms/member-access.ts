// Whether a room line may start a writable turn: every request on its way, and
// the owner of every bot that passed it on, may make bots work here.
import { handoffTarget } from "../../shared/bot-chain.ts";
import { roomResponders } from "../../shared/room-routing.ts";
import { joinedEntries, joinedEntry, joinedWorks, type JoinedEntry, type JoinedState } from "./joined.ts";

export type ChainLine = Pick<JoinedEntry, "seq" | "id" | "seat" | "replyToId" | "turnRootId"> & { author: { kind: string; id: string; owner?: string } };

export interface Chain<T extends ChainLine> {
  line(id: string): T | null;
  /** Who a person's or the host's line asks as, "host" for any of the host's PCs; null when the room can't tell. */
  person(line: T): string | null;
  /** A bot line's owner, named as `person` names people; null when the room can't tell. */
  owner(line: T): string | null;
  may(id: string): boolean;
  /** One of the host's own bots, answering under the host's switches. */
  hosted(line: T): boolean;
  /** Off in the host's switches: the host's bot could only read for them. */
  hostOff(id: string): boolean;
  /** The other requests a host bot's answer to `request` took along. */
  riders(answer: T, request: T): T[];
}

/** A read-only turn on the way hands no work. */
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
    if (who === null || !chain.may(who) || (viaHost && chain.hostOff(who))) return false;
    if (!bot) return true;
    const parent = entry.turnRootId && entry.replyToId ? null : chain.line(entry.turnRootId ?? entry.replyToId ?? "");
    if (!parent || parent.seq >= entry.seq) return false;
    const hosted = chain.hosted(entry);
    const asked = hosted && entry.replyToId ? [parent, ...chain.riders(entry, parent)] : [parent];
    return asked.every((request) => walk(request, entry.seq, viaHost || hosted));
  };
  return walk(line, Infinity, false);
}

/** Whether a room line may make one of this PC's bots work. */
export function memberLineWorks(roomId: string, me: string, state: JoinedState, entry: JoinedEntry): boolean {
  const works = joinedWorks(roomId);
  const seats = state.hostSeats ?? [];
  const here = (id: string) => state.people.some((person) => person.id === id);
  // this PC's person, the host for one of its PCs, or someone still in the room
  const as = (id: string) => (id === me ? me : seats.includes(id) ? (here(id) ? null : "host") : here(id) ? id : null);
  const bots = [...state.bots, ...(state.teamBots ?? [])];
  const names = [state.host, ...state.people.map((person) => person.name)];
  // a line the host made an ask of `botId` from; a missing quote can't rule one out
  const asks = (line: JoinedEntry, botId: string) => line.author.kind === "bot"
    ? Boolean(line.author.owner) && handoffTarget(line, bots, names)?.id === botId
    : (line.replyToId !== undefined && !joinedEntry(roomId, line.replyToId))
      || roomResponders(line.typed ?? line.text, bots, state.answers ?? { kind: "everyone" }, line.replyToId ? joinedEntry(roomId, line.replyToId) : null, undefined, names).some((bot) => bot.id === botId);
  return chainWorks(entry, {
    line: (id) => joinedEntry(roomId, id),
    person: ({ author, seat }) => author.kind === "host"
      ? (seat === undefined ? "host" : seat === me || seats.includes(seat) ? as(seat) : null)
      : (seat ?? author.id) !== author.id || (author.id !== me && seats.includes(author.id)) ? null : as(author.id),
    owner: ({ author }) => {
      const team = state.teamBots?.find((bot) => bot.id === author.id);
      const host = state.bots.some((bot) => bot.id === author.id);
      if (!team) return host && !author.owner ? "host" : null;
      return !host && author.owner === team.owner ? as(team.owner) : null;
    },
    may: (id) => id === me || works.has(id),
    hosted: ({ author }) => !author.owner && state.bots.some((bot) => bot.id === author.id),
    hostOff: (id) => state.people.find((person) => person.id === id)?.works === false,
    // the host starts a sole bot's oldest waiting request and takes every other waiting one along
    riders: (answer, request) => state.bots.length === 1
      ? joinedEntries(roomId, answer.seq - request.seq - 1, answer.seq).filter((line) => line.seq > request.seq && asks(line, answer.author.id))
      : [],
  });
}
