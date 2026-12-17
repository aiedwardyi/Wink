/** Rows read past the last place two heads' lines touched; a loop that comes back later than this goes unseen. */
const SPARE = 256;

type Side = { seen: Set<string>; open: string[] };

/** How many more rows `a` has under it than `b`: positive when `a` is deeper. It reads only to where the two lines meet, or to the end of the shorter. `depths` keeps rows already placed against each other, so a head that grows is told at once; the caller clears it when a row moves. */
export function depthLead(a: string, b: string, parentsOf: (id: string) => readonly string[], depths: Map<string, number>): number {
  if (a === b) return 0;
  const [left, right] = [depthNear(a, parentsOf, depths), depthNear(b, parentsOf, depths)];
  if (left !== undefined && right !== undefined) return left - right;
  const sides: Side[] = [a, b].map((id) => ({ seen: new Set([id]), open: [id] }));
  const shared: Side = { seen: new Set(), open: [] };
  const add = (side: Side, id: string) => {
    if (side.seen.has(id)) return;
    side.seen.add(id);
    side.open.push(id);
  };
  const climb = (side: Side, other: Side) => {
    const id = side.open.pop();
    if (id === undefined) return;
    if (other.seen.has(id) || shared.seen.has(id)) add(shared, id);
    else for (const up of parentsOf(id)) add(side, up);
  };
  for (let spare = SPARE; spare > 0;) {
    climb(sides[0]!, sides[1]!);
    climb(sides[1]!, sides[0]!);
    const closed = sides.map((side) => !side.open.length);
    // past the meeting point both lines are one: run through what either side read, then one row at a time
    for (let id = shared.open.pop(); id !== undefined; id = shared.open.pop()) {
      for (const up of parentsOf(id)) add(shared, up);
      if (sides.some((side) => side.seen.has(id!))) spare = SPARE;
      else {
        if (closed[0] && closed[1]) spare--;
        break;
      }
    }
    if (closed[0] && closed[1] && !shared.open.length) break;
    if (shared.seen.size) continue;
    if (closed[0] && sides[1]!.seen.size > sides[0]!.seen.size) return -1;
    if (closed[1] && sides[0]!.seen.size > sides[1]!.seen.size) return 1;
  }
  const own = sides.map((side) => [...side.seen].filter((id) => !shared.seen.has(id)));
  const meets = own.map((ids, index) => ids.length ? parentsOf(ids.at(-1)!)[0] : [a, b][index]!);
  if (meets[0] !== undefined && meets[0] === meets[1] && own.every((ids) => ids.every((id) => parentsOf(id).length === 1))) {
    depths.clear();
    // a head among the rows below the meeting point closes a loop, so it is never told from memory
    for (const id of shared.seen) depths.set(id, NaN);
    depths.set(meets[0], 0);
    for (const ids of own) ids.forEach((id, index) => depths.set(id, ids.length - index));
  }
  return own[0]!.length - own[1]!.length;
}

function depthNear(leaf: string, parentsOf: (id: string) => readonly string[], depths: Map<string, number>): number | undefined {
  const walked: string[] = [];
  for (let id = leaf; walked.length < SPARE;) {
    const known = depths.get(id);
    if (known !== undefined) {
      if (Number.isNaN(known)) return undefined;
      walked.forEach((row, index) => depths.set(row, known + walked.length - index));
      return known + walked.length;
    }
    const up = parentsOf(id);
    if (up.length !== 1) return undefined;
    walked.push(id);
    id = up[0]!;
  }
  return undefined;
}
