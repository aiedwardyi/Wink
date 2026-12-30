import { fromMember } from "../../shared/room-routing.ts";
import { isVisitor } from "../../shared/visitors.ts";

type RoomLine = { id: string; seq: number; author: { kind: string; id: string; owner?: string }; typed?: string; replyToId?: string; turnRootId?: string; requestIds?: readonly string[] };

export function roomTurnRoot(entry: RoomLine, find: (id: string) => RoomLine | null): string | undefined {
  while (entry.author.kind === "bot") {
    if (entry.turnRootId) return entry.turnRootId;
    if (!entry.replyToId) return undefined;
    const parent = find(entry.replyToId);
    if (!parent) return entry.replyToId;
    if (parent.seq >= entry.seq) return undefined;
    entry = parent;
  }
  return entry.id;
}

/**
 * Whether members typed all this line goes back to, so what a bot hands on is still the team's. A pressed answer has "" as its `typed`.
 * The requests come first: after a wake, the root a hand-on carries is an older line. A post with neither root nor quote only borrows one.
 */
export function membersBegan(line: RoomLine | null, find: (id: string) => RoomLine | null): boolean {
  const seen = new Set<string>();
  const pending = [line];
  while (pending.length) {
    const current = pending.pop();
    if (!current) return false;
    if (current.author.kind !== "bot") {
      if (current.typed === "" || !fromMember(current.author)) return false;
      continue;
    }
    if (seen.has(current.id)) continue;
    seen.add(current.id);
    const root = current.turnRootId ?? current.replyToId;
    if (!root) return false;
    for (const id of current.requestIds?.length ? current.requestIds : [root]) {
      const parent = find(id);
      pending.push(parent && parent.seq < current.seq ? parent : null);
    }
  }
  return true;
}

/** Whether a member's reply to a guest began what this line belongs to: the guest's words may stand in every answer after it. */
export function aboutGuest(line: RoomLine | null, find: (id: string) => RoomLine | null): boolean {
  const first = line?.author.kind === "bot" ? find(roomTurnRoot(line, find) ?? "") : line;
  const quote = first?.replyToId ? find(first.replyToId) : null;
  return quote !== null && isVisitor(quote.author);
}

/** Whether only the owner's own bots passed this line on. A line the room no longer has tells nothing. */
export function passedByOwn(line: RoomLine, own: (owner?: string) => boolean, find: (id: string) => RoomLine | null): boolean {
  return line.author.kind !== "bot" || (own(line.author.owner) && (line.requestIds?.length ? line.requestIds : [line.turnRootId ?? line.replyToId ?? ""]).every((id) => {
    const asked = find(id);
    return !asked || (asked.seq < line.seq && passedByOwn(asked, own, find));
  }));
}

/** An older Stop with no sender belongs to the host. Only this PC can stop all its own bots. */
export type RoomStop = { seq: number; until?: number; by?: string; local?: boolean };

export function chainHalted(line: RoomLine, stop: RoomStop | undefined, find: (id: string) => RoomLine | null): boolean {
  if (!stop) return false;
  const seen = new Set<string>();
  const pending = [line];
  while (pending.length) {
    const current = pending.pop()!;
    if (current.author.kind !== "bot") {
      if (current.seq <= stop.seq && (stop.local || (current.author.kind === "host" ? "host" : current.author.id) === (stop.by ?? "host"))) return true;
      continue;
    }
    if (seen.has(current.id)) continue;
    seen.add(current.id);
    let linked = false;
    for (const id of [current.turnRootId, current.replyToId, ...current.requestIds ?? []]) {
      const parent = id && find(id);
      if (parent && parent.seq < current.seq) {
        linked = true;
        pending.push(parent);
      }
    }
    if (!linked && (!stop.by || stop.by === "host" || stop.local) && (stop.until === undefined || current.seq < stop.until)) return true;
  }
  return false;
}
