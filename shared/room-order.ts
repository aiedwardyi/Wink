export type RoomLine = { id: string; at: number; parentId?: string | null };

const byTime = (a: RoomLine, b: RoomLine) => a.at - b.at || (a.id < b.id ? -1 : 1);

/** Lines from before parents hang on the one before them in time: which one was saved before them differs between PCs. */
export function linkOldLines<T extends RoomLine>(rows: T[]): T[] {
  const old = rows.filter((row) => row.parentId === undefined).sort(byTime);
  old.forEach((row, index) => { row.parentId = old[index - 1]?.id ?? null; });
  return rows;
}

/** The one order every PC shows, however the lines got here: down the parents to `head`, what hangs beside that way right below its line, equals by time and id. Lines that do not lead there come first. In a `part` of a group, lines whose own line is not in it stay in the order they came: only the whole group says where they stand. */
export function roomOrder<T extends RoomLine>(rows: T[], head: string | null | undefined, part = false): T[] {
  if (rows.every((row, index) => (index ? row.parentId === rows[index - 1]!.id : !row.parentId))) return rows;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const above = (row: T) => byId.get(row.parentId ?? "");
  const up: T[] = [];
  for (let row = byId.get(head ?? ""); row && up.length <= byId.size; row = above(row)) up.push(row);
  if (up.length === byId.size) return up.reverse();
  const way = new Set(up);
  const beside = new Set([...byId.values()].filter((row) => !way.has(row)).sort(byTime));
  const under = new Map<T | undefined, T[]>();
  for (const row of beside) {
    const line = above(row);
    if (under.get(line)?.push(row) === undefined) under.set(line, [row]);
  }
  const grow = (top: T): T[] => {
    const tree: T[] = [];
    for (const next = [top]; next.length; ) {
      const row = next.pop()!;
      if (!beside.delete(row)) continue;
      tree.push(row);
      next.push(...(under.get(row)?.reverse() ?? []));
    }
    return tree;
  };
  const tops = ((part ? rows.filter((row) => beside.has(row) && !above(row)) : under.get(undefined)) ?? []).flatMap(grow);
  const main = [...way].reverse().flatMap((row) => [row, ...(under.get(row)?.flatMap(grow) ?? [])]);
  // the rest hangs in loops, each opened by its oldest line
  return [...tops, ...[...beside].flatMap(grow), ...main];
}
