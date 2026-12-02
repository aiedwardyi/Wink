import type { MapWorker } from "../../shared/map-pane";

const byPath = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export interface MapClash { path: string; ids: string[]; same: boolean }

// Ranges within 3 lines count as the same lines: that is where a merge stops for a person.
const near = (a: readonly [number, number][], b: readonly [number, number][]) => a.some(([s, e]) => b.some(([t, u]) => s <= u + 3 && t <= e + 3));

export function mapClashes(workers: readonly MapWorker[]): MapClash[] {
  const owners = new Map<string, { id: string; ranges?: [number, number][] }[]>();
  for (const worker of workers) for (const file of worker.files) {
    const list = owners.get(file.path);
    if (list) list.push({ id: worker.id, ranges: file.ranges }); else owners.set(file.path, [{ id: worker.id, ranges: file.ranges }]);
  }
  const clashes: MapClash[] = [];
  for (const [path, list] of owners) if (list.length > 1) clashes.push({ path, ids: list.map(owner => owner.id),
    same: list.some((a, i) => list.some((b, j) => j > i && !!a.ranges && !!b.ranges && near(a.ranges, b.ranges))) });
  return clashes.sort((x, y) => Number(y.same) - Number(x.same) || byPath(x.path, y.path));
}
