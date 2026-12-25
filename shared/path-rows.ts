const picked = new WeakMap<readonly unknown[], Map<(row: never) => boolean, readonly number[]>>();

/** Keeps what is picked from rows that change: every write to them must then call placed, or this again. */
export const trackPlaces = (rows: readonly unknown[]): void => void picked.set(rows, new Map());

/** The row at `at` was added or replaced. */
export function placed<T>(rows: readonly T[], at: number): void {
  const known = picked.get(rows) as Map<(row: T) => boolean, readonly number[]> | undefined;
  for (const [pick, places] of known ?? []) {
    const takes = pick(rows[at]!);
    if (places.lastIndexOf(at) >= 0 === takes) continue;
    known!.set(pick, takes ? [...places, at].sort((a, b) => a - b) : places.filter((place) => place !== at));
  }
}

/** Where the rows `pick` takes stand in `path`, kept while it is frozen or tracked; `pick` is one function for the whole app, never made per call. */
export function pathPlaces<T>(path: readonly T[], pick: (row: T) => boolean): readonly number[] {
  const known = picked.get(path)?.get(pick);
  if (known) return known;
  const places: number[] = [];
  for (let i = 0; i < path.length; i++) if (pick(path[i]!)) places.push(i);
  if (Object.isFrozen(path) && !picked.has(path)) trackPlaces(path);
  picked.get(path)?.set(pick, places);
  return places;
}

export const pathRows = <T>(path: readonly T[], pick: (row: T) => boolean): T[] => pathPlaces(path, pick).map((at) => path[at]!);

/** `path` is `from` with other rows only at `changed`: what was picked there holds here once those are read. */
export function keepPlaces<T>(from: readonly T[], path: readonly T[], changed: readonly number[]): void {
  const known = picked.get(from) as Map<(row: T) => boolean, readonly number[]> | undefined;
  if (!known) return;
  const read = new Set(changed);
  picked.set(path, new Map([...known].map(([pick, places]) => {
    const now = [...read].filter((at) => pick(path[at]!));
    const kept = places.filter((at) => !read.has(at));
    return [pick, now.length ? [...kept, ...now].sort((a, b) => a - b) : kept];
  })));
}

export const isCompactionRow = (row: { kind?: string }) => row.kind === "compaction";
