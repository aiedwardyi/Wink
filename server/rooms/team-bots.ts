// Teammates' own bots in a hosted room. Each runs on its owner's PC and posts
// through the door under an id this PC mints; only its owner may post as it.
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { botAvatarChoiceSchema } from "../../shared/bot-avatar.ts";
import { isRoomPortrait, PORTRAIT_PREFIX } from "../../shared/room-portrait.ts";
import { roomsDatabase, RoomError } from "./db.ts";
import { checkedRoomName } from "./names.ts";

export interface TeamBot {
  id: string;
  owner: string;
  name: string;
  color: string;
  mascotStyle?: string;
  portrait?: string;
}

const TEAM_BOTS_PER_PERSON = 5;

const ready = new WeakSet<DatabaseSync>();

function db(): DatabaseSync {
  const database = roomsDatabase();
  if (!ready.has(database)) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS room_bots (
        room_id TEXT NOT NULL,
        id TEXT NOT NULL,
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        color TEXT NOT NULL,
        mascot TEXT,
        at INTEGER NOT NULL,
        PRIMARY KEY (room_id, id)
      );
    `);
    const columns = (database.prepare("PRAGMA table_info(room_bots)").all() as Array<{ name: string }>).map((column) => column.name);
    if (!columns.includes("mascot")) database.exec("ALTER TABLE room_bots ADD COLUMN mascot TEXT");
    if (!columns.includes("portrait")) database.exec("ALTER TABLE room_bots ADD COLUMN portrait TEXT");
    ready.add(database);
  }
  return database;
}

export function teamBots(roomId: string): TeamBot[] {
  const rows = db().prepare("SELECT id, owner, name, color, mascot, portrait FROM room_bots WHERE room_id = ? ORDER BY at, rowid").all(roomId) as Array<Omit<TeamBot, "mascotStyle" | "portrait"> & { mascot: string | null; portrait: string | null }>;
  return rows.map(({ mascot, portrait, ...bot }) => ({ ...bot, ...(mascot ? { mascotStyle: mascot } : {}), ...(portrait ? { portrait } : {}) }));
}

/** Only a 64 px square WebP with no animation: anything else could be a tracker or a large file in disguise. */
function validPortrait(value: unknown): value is string {
  if (!isRoomPortrait(value)) return false;
  const b = Buffer.from(value.slice(PORTRAIT_PREFIX.length), "base64");
  if (b.length < 30 || b.toString("latin1", 0, 4) !== "RIFF" || b.readUInt32LE(4) !== b.length - 8 || b.toString("latin1", 8, 12) !== "WEBP") return false;
  const kind = b.toString("latin1", 12, 16);
  if (kind === "VP8 ") return !(b[20]! & 1) && b.toString("hex", 23, 26) === "9d012a" && b.readUInt16LE(26) === 64 && b.readUInt16LE(28) === 64;
  return kind === "VP8X" && !(b[20]! & 2) && b.readUIntLE(24, 3) === 63 && b.readUIntLE(27, 3) === 63;
}

/** The owner's new picture and pick for their bot; false when nothing changed. */
export function updateTeamBotLook(roomId: string, owner: string, id: string, fields: Record<string, unknown>): boolean {
  const bots = teamBots(roomId);
  const bot = bots.find((each) => each.owner === owner && each.id === id);
  if (!bot) throw new RoomError(404, "not found");
  const style = botAvatarChoiceSchema.safeParse(fields.mascotStyle).data;
  const portrait = fields.portrait;
  if (portrait !== undefined && !validPortrait(portrait)) throw new RoomError(400, "bad portrait");
  if (bot.mascotStyle === style && bot.portrait === portrait) return false;
  // the whole roster stays well inside the stream's 256 KB frame
  const total = bots.reduce((sum, each) => sum + (each.id === id ? 0 : each.portrait?.length ?? 0), 0);
  if (total + (portrait?.length ?? 0) > 96 * 1024) throw new RoomError(413, "room portraits too large");
  db().prepare("UPDATE room_bots SET mascot = ?, portrait = ? WHERE room_id = ? AND owner = ? AND id = ?").run(style ?? null, portrait ?? null, roomId, owner, id);
  return true;
}

export const teamBot = (roomId: string, id: string): TeamBot | null => teamBots(roomId).find((bot) => bot.id === id) ?? null;

/** `taken` is every other name in the room. */
export function addTeamBot(roomId: string, owner: string, name: unknown, color: unknown, taken: readonly string[], mascotStyle?: unknown): TeamBot {
  const bots = teamBots(roomId);
  if (bots.filter((bot) => bot.owner === owner).length >= TEAM_BOTS_PER_PERSON) throw new RoomError(409, "too many bots");
  const checked = checkedRoomName(name, [...taken, ...bots.map((bot) => bot.name)]);
  if (!checked.ok) throw new RoomError(409, checked.error);
  const style = botAvatarChoiceSchema.safeParse(mascotStyle).data;
  // Teammate PCs read ids as [\w-]{1,64}.
  const bot: TeamBot = { id: `tb-${randomBytes(12).toString("base64url")}`, owner, name: checked.name, color: typeof color === "string" && /^[\w#-]{1,32}$/.test(color) ? color : "", ...(style ? { mascotStyle: style } : {}) };
  db().prepare("INSERT INTO room_bots (room_id, id, owner, name, color, mascot, at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(roomId, bot.id, owner, bot.name, bot.color, style ?? null, Date.now());
  return bot;
}

/** Only that owner's bot when `owner` is given; the host removes any. */
export function removeTeamBot(roomId: string, id: string, owner?: string): boolean {
  return owner === undefined
    ? db().prepare("DELETE FROM room_bots WHERE room_id = ? AND id = ?").run(roomId, id).changes > 0
    : db().prepare("DELETE FROM room_bots WHERE room_id = ? AND id = ? AND owner = ?").run(roomId, id, owner).changes > 0;
}

export function removePersonTeamBots(roomId: string, owner: string): boolean {
  return db().prepare("DELETE FROM room_bots WHERE room_id = ? AND owner = ?").run(roomId, owner).changes > 0;
}
