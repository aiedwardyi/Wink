// People tab's one list of people: each bot once, directly under the person who brought it, matched by owner id only.
type RosterKind = "you" | "host" | "person" | "removed";
export type RosterHead = { id: string; name: string; kind: RosterKind; seats?: readonly string[] };

const RANK = { you: 0, host: 1, person: 2, removed: 3 } satisfies Record<RosterKind, number>;
const names = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

/** You, the host, everyone else A-Z, then removed people: a row moves only when its name does. A bot whose owner is no one listed here, a removed person included, is a stray. */
export function groupRoster<H extends RosterHead, B extends { owner: string }>(heads: readonly H[], bots: readonly B[]) {
  const rows = [...heads]
    .sort((a, b) => RANK[a.kind] - RANK[b.kind] || names.compare(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((head): H & { bots: B[] } => ({ ...head, bots: [] }));
  const owners = new Map<string, B[]>();
  for (const row of rows) if (row.kind !== "removed") for (const id of [row.id, ...(row.seats ?? [])]) owners.set(id, row.bots);
  const strays: B[] = [];
  for (const bot of bots) (owners.get(bot.owner) ?? strays).push(bot);
  return { rows, strays };
}

export const rowKey = (row: RosterHead) => `${row.kind}:${row.id}`;

/** Rows keep the places they had in `before`; rows new since then go last. */
export function keepOrder<R extends RosterHead>(rows: readonly R[], before: readonly string[]): R[] {
  const at = new Map(before.map((key, index) => [key, index]));
  return [...rows].sort((a, b) => (at.get(rowKey(a)) ?? before.length) - (at.get(rowKey(b)) ?? before.length));
}
