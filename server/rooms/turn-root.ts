type RoomLine = { id: string; seq: number; author: { kind: string }; replyToId?: string; turnRootId?: string };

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

/** The request a line is on: where it began, and whether another line is on it too. */
export function requestOf(entry: RoomLine, find: (id: string) => RoomLine | null): { from: number; has(line: RoomLine): boolean } {
  const began = (line: RoomLine): string => {
    const known = roomTurnRoot(line, find);
    if (known !== undefined) return known;
    // no person's line: a post a bot made on its own began it
    for (let parent = line.replyToId ? find(line.replyToId) : null; parent && parent.seq < line.seq; parent = line.replyToId ? find(line.replyToId) : null) line = parent;
    return line.id;
  };
  const root = began(entry);
  return { from: find(root)?.seq ?? 0, has: (line) => began(line) === root };
}

/** A room Stop: the newest line it was pressed at, and the first line a person or the host wrote after it. */
export type RoomStop = { seq: number; until?: number };

/** Whether a bot's line wakes no bot: no person or host spoke since the Stop, or its chain began at or before it. */
export function chainHalted(line: RoomLine, stop: RoomStop | undefined, find: (id: string) => RoomLine | null): boolean {
  if (!stop) return false;
  if (stop.until === undefined || line.seq < stop.until) return true;
  const root = roomTurnRoot(line, find);
  return root !== undefined && (find(root)?.seq ?? Infinity) <= stop.seq;
}
