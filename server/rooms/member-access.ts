// Follow each recorded request back to its starter. A relay's own Auto or Ask
// setting applies only to its turn.
import { joinedEntries, joinedEntry, joinedWorks, type JoinedEntry, type JoinedState } from "./joined.ts";
import { roomTurnRoot } from "./turn-root.ts";

export type ChainLine = Pick<JoinedEntry, "seq" | "id" | "seat" | "replyToId" | "turnRootId" | "requestIds"> & { author: { kind: string; id: string; owner?: string } };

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
    if (entry.turnRootId && entry.replyToId) return false;
    const hosted = chain.hosted(entry);
    // A teammate's bot hands off under its owner's own switch. Legacy replies without a recorded switch only vouch for the sender.
    if ((!hosted || !entry.requestIds) && (!chain.may(who) || (viaHost && chain.hostOff(who)))) return false;
    if (!hosted && entry.requestIds && (entry.requestIds.length !== 1 || entry.requestIds[0] !== entry.replyToId)) return false;
    const asked = (entry.requestIds ?? [entry.turnRootId ?? entry.replyToId ?? ""]).map((id) => chain.line(id));
    if (!asked.length || asked.some((request) => !request || request.seq >= entry.seq)) return false;
    // an older host names no requests: its answer may have taken along anyone's earlier line, and its hop may have passed another bot
    const passed = (other: T) => other.author.kind === "bot" && roomTurnRoot(other, (id) => chain.line(id)) === asked[0]!.id;
    if (hosted && !entry.requestIds && (entry.replyToId || chain.between(asked[0]!, entry).some(passed))) return false;
    return asked.every((request) => walk(request!, entry.seq, viaHost || hosted));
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
    between: (after, before) => joinedEntries(roomId, before.seq - after.seq - 1, before.seq).filter((line) => line.seq > after.seq),
  });
}
