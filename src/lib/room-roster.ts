// Group Details' one list of people: each bot once, under the person who brought it, matched by owner id only.
import { roomHostSeats, roomPeople, roomRemoved, roomTeamBots, type JoinedView } from "@/lib/team-rooms";
import type { Group } from "@/state/store-types";

export type RosterKind = "you" | "host" | "person" | "removed";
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

/** Only you in the group: Group Details keeps the flat Bots list. */
export const hostNests = (group: Group) => roomPeople(group).length > 0;
export const joinedNests = (room: JoinedView) => Boolean(room.state?.teamBots) && !(room.me.host && !room.state?.people.length);

/** On the host PC you are the host, so your synced PCs' bots are yours. */
export const hostRoster = (group: Group) =>
  groupRoster(
    [
      { id: "", name: "", kind: "you" as const, seats: roomHostSeats(group) ?? [] },
      ...roomPeople(group).map((person) => ({ ...person, kind: "person" as const })),
      ...roomRemoved(group).map((person) => ({ ...person, kind: "removed" as const })),
    ],
    roomTeamBots(group),
  );

/** On a joined PC the host's synced PCs, this one too when it is one of them, bring the host's bots; `state.bots` adds the host PC's own. */
export const joinedRoster = (room: JoinedView) =>
  groupRoster(
    [
      { id: "", name: room.state?.host ?? "", kind: "host" as const, seats: room.state?.hostSeats ?? [] },
      ...(room.state?.people ?? []).map((person) => ({ ...person, kind: person.id === room.me.id ? ("you" as const) : ("person" as const) })),
    ],
    room.state?.teamBots ?? [],
  );
