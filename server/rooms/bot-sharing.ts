// "Share with everyone": each bot's own switch in a hosted room, the host's bots and teammates' alike.
import { hasTable, makeTable } from "../lazy-table.ts";
import { botAccess } from "../owner-search.ts";
import type { HostedGroup } from "./asks.ts";
import { roomPeople, roomsDatabase, type RoomPerson } from "./db.ts";
import { teamBot } from "./team-bots.ts";

/** The table is made at the first use of the switch, so a drive with no room left still runs the groups. */
const shares = () => (hasTable(roomsDatabase(), "bot_shares") ? roomsDatabase() : undefined);

/** Bots whose owner ever used the switch here; any other bot keeps the older per-person one. */
export function botShares(roomId: string): Map<string, boolean> {
  const rows = (shares()?.prepare("SELECT bot_id, shared FROM bot_shares WHERE room_id = ?").all(roomId) ?? []) as Array<{ bot_id: string; shared: number }>;
  return new Map(rows.map((row) => [row.bot_id, row.shared === 1]));
}

export function botShared(roomId: string, botId: string): boolean | undefined {
  const row = shares()?.prepare("SELECT shared FROM bot_shares WHERE room_id = ? AND bot_id = ?").get(roomId, botId) as { shared: number } | undefined;
  return row && row.shared === 1;
}

/** Only for the bot's owner: `seat` is "host" for any of the host's PCs, else a person id. */
export function shareBot(group: HostedGroup, seat: string, botId: string, on: boolean): boolean {
  const { roomId } = group.hosted;
  const owner = group.memberIds.includes(botId) ? "host" : teamBot(roomId, botId)?.owner;
  if (!owner || (roomPeople(roomId, true).find((person) => person.id === owner)?.host ? "host" : owner) !== seat) return false;
  makeTable(roomsDatabase(), "bot_shares", "room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE, bot_id TEXT NOT NULL, shared INTEGER NOT NULL, PRIMARY KEY (room_id, bot_id)")
    .prepare("INSERT OR REPLACE INTO bot_shares (room_id, bot_id, shared) VALUES (?, ?, ?)").run(roomId, botId, Number(on));
  return true;
}

/** A bot taken out of the group comes back unshared. */
export function unshareLeft(roomId: string, botIds: readonly string[]): void {
  shares()?.prepare("UPDATE bot_shares SET shared = 0 WHERE room_id = ? AND bot_id IN (SELECT value FROM json_each(?))").run(roomId, JSON.stringify(botIds));
}

/** What each seat may ask of one of the host's bots. */
export function hostBotAccess(roomId: string, botId: string, people: readonly RoomPerson[]) {
  const shared = botShared(roomId, botId);
  return (seat: string) => botAccess(seat, { id: botId, owner: "host", shared }, Boolean(people.find((person) => person.id === seat)?.works));
}
