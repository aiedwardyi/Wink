import { parentPlaces } from "./parent-places.ts";

/** Takes a row by itself and the row before it. */
type Pick<T> = (row: T, before?: T) => boolean;
const picked = new WeakMap<readonly unknown[], Map<Pick<never>, readonly number[]>>();
// weak: a closed database keeps its module, and this one with it, and these functions would keep the whole server
const kinds = new Set<WeakRef<Pick<never>>>();
const reads = new WeakMap<Pick<never>, (row: never) => unknown>();
/** A kind of row whose places a loaded chat keeps from the start. `read` keeps what a turn needs of each such row. */
export const rowKind = <T>(pick: Pick<T>, read?: (row: T) => unknown): Pick<T> => {
  kinds.add(new WeakRef(pick));
  if (read) reads.set(pick, read);
  return pick;
};
const parents = new WeakMap<readonly unknown[], ReadonlyMap<number, number>>();
const andNext = (rows: readonly unknown[], at: number) => at + 1 < rows.length ? [at, at + 1] : [at];

const merged = (places: readonly number[], more: readonly number[]) =>
  places.length && places.at(-1)! > more[0]! ? [...places, ...more].sort((a, b) => a - b) : [...places, ...more];

/** Keeps what is picked from rows that change: every write to them must then call placed, or this again. */
export function trackPlaces(rows: readonly unknown[]): void {
  picked.set(rows, new Map());
  parents.delete(rows);
}

/** Finds every kind among the rows from `from` on, as a chat loads: one read of a row serves them all. */
export function sortRows<T>(rows: readonly T[], from: number): void {
  if (!picked.has(rows)) trackPlaces(rows);
  const known = picked.get(rows)!;
  for (const ref of kinds as Set<WeakRef<Pick<T>>>) {
    const kind = ref.deref();
    if (!kind) continue;
    const read = reads.get(kind) as ((row: T) => unknown) | undefined;
    const places = known.get(kind) as number[] | undefined ?? [];
    let at = known.has(kind) ? from : 0;
    while (places.at(-1)! >= at) places.pop();
    for (; at < rows.length; at++) {
      if (!kind(rows[at]!, rows[at - 1])) continue;
      places.push(at);
      read?.(rows[at]!);
    }
    known.set(kind, places);
  }
}

/** How many of `places`, in order, stand before `end`. */
export function placesBefore(places: readonly number[], end: number): number {
  let low = 0;
  for (let high = places.length; low < high; ) {
    const middle = (low + high) >> 1;
    if (places[middle]! < end) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** The store's rows, where an id is one row's own. */
export const tracksPlaces = (rows: readonly unknown[]): boolean => picked.has(rows);

/** The row at `at` was added or replaced. */
export function placed<T>(rows: readonly T[], at: number): void {
  parents.delete(rows);
  const known = picked.get(rows) as Map<Pick<T>, readonly number[]> | undefined;
  for (const pick of known?.keys() ?? []) for (const read of andNext(rows, at)) {
    const places = known!.get(pick)!;
    const takes = pick(rows[read]!, rows[read - 1]);
    if (places.lastIndexOf(read) >= 0 === takes) continue;
    known!.set(pick, takes ? merged(places, [read]) : places.filter((place) => place !== read));
  }
}

/** Where the rows `pick` takes stand in `path`, kept while it is frozen or tracked; `pick` is one function for the whole app, never made per call. */
export function pathPlaces<T>(path: readonly T[], pick: Pick<T>): readonly number[] {
  const known = picked.get(path)?.get(pick);
  if (known) return known;
  const places: number[] = [];
  let before: T | undefined;
  for (let i = 0; i < path.length; i++) {
    const row = path[i]!;
    if (pick(row, before)) places.push(i);
    before = row;
  }
  if (Object.isFrozen(path) && !picked.has(path)) trackPlaces(path);
  picked.get(path)?.set(pick, places);
  return places;
}

export const pathRows = <T>(path: readonly T[], pick: Pick<T>): T[] => pathPlaces(path, pick).map((at) => path[at]!);

/** `path` is `from` with other rows only at `changed`: what was picked there holds here once those are read. */
export function keepPlaces<T>(from: readonly T[], path: readonly T[], changed: readonly number[]): void {
  const known = picked.get(from) as Map<Pick<T>, readonly number[]> | undefined;
  if (!known) return;
  const read = new Set(changed.flatMap((at) => andNext(path, at)).sort((a, b) => a - b));
  const [first = path.length] = read;
  picked.set(path, new Map([...known].map(([pick, places]) => {
    const now = [...read].filter((at) => pick(path[at]!, path[at - 1]));
    const kept = places.at(-1)! >= first ? places.filter((at) => !read.has(at)) : places;
    return [pick, now.length ? merged(kept, now) : kept];
  })));
}

type Linked = { id?: string; parentId?: string | null };
/** A row whose parent is not the row before it. */
export const strays = rowKind((row: Linked, before?: Linked): boolean => before !== undefined && row.parentId !== before.id);

/** Each row's parent is the row before it. */
export const isLinked = (path: readonly Linked[]): boolean => !pathPlaces(path, strays).length;

/** Keeps where the parents of the first row and the strays stand, by an index of every id, until a row changes. */
export function keepParents(rows: readonly Linked[], placeOf: ReadonlyMap<string, number>): void {
  parents.set(rows, new Map([0, ...pathPlaces(rows, strays)].map((at) => [at, placeOf.get(rows[at]?.parentId ?? "") ?? -1])));
}

type Run = readonly [from: number, to: number];

/** The path up from `leaf`, root first, as runs of rows that each follow their parent. */
export function pathRuns(rows: readonly Linked[], leaf: number): Run[] {
  const breaks = pathPlaces(rows, strays);
  const above = parents.get(rows);
  let every: Int32Array | undefined;
  const runs: Run[] = [];
  for (let at = leaf, left = rows.length; at >= 0 && left > 0; ) {
    const start = breaks[placesBefore(breaks, at + 1) - 1] ?? 0;
    runs.push([Math.max(start, at + 1 - left), at + 1]);
    left -= at + 1 - start;
    at = !rows[start]!.parentId ? -1 : above?.get(start) ?? (every ??= parentPlaces(rows))[start]!;
  }
  return runs.reverse();
}

/** `path`, frozen, is `runs` of `rows`: what was found there holds here, and nothing in it strays. */
export function carryPlaces(rows: readonly unknown[], path: readonly unknown[], runs: readonly Run[]): void {
  const found = new Map<Pick<never>, readonly number[]>();
  for (const [pick, places] of picked.get(rows) ?? []) {
    const here: number[] = [];
    let before = 0;
    for (const [from, to] of runs) {
      for (let at = placesBefore(places, from); places[at]! < to; at++) here.push(places[at]! - from + before);
      before += to - from;
    }
    found.set(pick, here);
  }
  picked.set(path, found.set(strays, []));
}

export const isNoteRow = rowKind((row: { kind?: string }) => row.kind === "note");
