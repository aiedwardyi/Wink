import { joinsAfter, type RoomJoin } from "../../shared/visitors";

type Row = { id?: string; at: number; hidden?: boolean };

/** A folded answer can come after other messages, far below its question. */
export function joinsOutsideCards<T extends { id: string }>(joins: readonly RoomJoin[], rows: readonly T[], folded: ReadonlyMap<string, string>, entry: (row: T) => string | undefined) {
  if (!joins.length || !folded.size) return joins;
  const before = new Map<string, string>();
  let previous: string | undefined;
  for (const row of rows) {
    const id = entry(row);
    if (!id) continue;
    if (!folded.has(row.id)) previous = id;
    else if (previous) before.set(id, previous);
  }
  return joins.map((join) => {
    const afterId = join.afterId && before.get(join.afterId);
    return afterId ? { ...join, afterId } : join;
  });
}

export function placeJoins(joins: readonly RoomJoin[], rows: readonly Row[], fromTop: boolean, liveTail = true) {
  const at = new Map<number, RoomJoin[]>();
  const tail: RoomJoin[] = [];
  if (!joins.length) return { at, tail };
  // Before join positions were saved, the host put them before the first visible row at or after their time.
  const first = rows.findIndex((row) => !row.hidden);
  const legacy = joins.filter((join) => join.afterId === undefined).sort((a, b) => a.at - b.at);
  for (const join of legacy) {
    const index = rows.findIndex((row) => !row.hidden && row.at >= join.at);
    if (index === -1) {
      if (liveTail) tail.push(join);
    } else if (index !== first || fromTop) {
      const group = at.get(index) ?? [];
      at.set(index, [...group, join]);
    }
  }
  const after = joinsAfter(joins);
  let pending = fromTop ? after.get(null) ?? [] : [];
  for (const [i, row] of rows.entries()) {
    if (!row.hidden && pending.length) {
      at.set(i, (at.get(i) ?? []).concat(pending));
      pending = [];
    }
    const group = row.id && after.get(row.id);
    if (group) pending = pending.concat(group);
  }
  return { at, tail: tail.concat(pending) };
}
