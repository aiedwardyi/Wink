/** Each row's parent's index, or -1. Few rows of a long chat sit elsewhere than right after their parent, so only those parents are looked up by id. */
export function parentPlaces(rows: readonly { id?: string; parentId?: string | null }[]): Int32Array {
  const above = new Int32Array(rows.length);
  const far = new Map<string, number>();
  let before: string | undefined;
  rows.forEach(({ id, parentId }, at) => {
    const near = !!parentId && before === parentId;
    before = id;
    above[at] = near ? at - 1 : -1;
    if (parentId && !near) far.set(parentId, -1);
  });
  if (!far.size) return above;
  rows.forEach(({ id }, at) => {
    if (id && far.has(id)) far.set(id, at);
  });
  rows.forEach(({ parentId }, at) => {
    if (parentId && above[at] === -1) above[at] = far.get(parentId)!;
  });
  return above;
}
