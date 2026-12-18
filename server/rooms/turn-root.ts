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
