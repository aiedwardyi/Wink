// Teammates' own bots in a hosted room. Each runs on its owner's PC and posts
// through the door under an id this PC mints; only its owner may post as it.
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { botAvatarChoiceSchema } from "../../shared/bot-avatar.ts";
import { roomModel, type RoomModel } from "../../shared/room-model.ts";
import { roomsDatabase, RoomError } from "./db.ts";
import { checkedRoomName } from "./names.ts";
import { validPortrait } from "./portrait.ts";

export interface TeamBot {
  id: string;
  owner: string;
  name: string;
  color: string;
  mascotStyle?: string;
  portrait?: string;
  /** Its engine and model name, as its owner's PC sent them. */
  model?: RoomModel;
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
    if (!columns.includes("model")) database.exec("ALTER TABLE room_bots ADD COLUMN model TEXT");
    ready.add(database);
  }
  return database;
}

/** `by` leaves out the bots added after that time. */
export function teamBots(roomId: string, by = Number.MAX_SAFE_INTEGER): TeamBot[] {
  const rows = db().prepare("SELECT id, owner, name, color, mascot, portrait, model FROM room_bots WHERE room_id = ? AND at <= ? ORDER BY at, rowid").all(roomId, by) as Array<Omit<TeamBot, "mascotStyle" | "portrait" | "model"> & { mascot: string | null; portrait: string | null; model: string | null }>;
  return rows.map(({ mascot, portrait, model, ...bot }) => {
    const shown = model ? savedModel(model) : undefined;
    return { ...bot, ...(mascot ? { mascotStyle: mascot } : {}), ...(portrait ? { portrait } : {}), ...(shown ? { model: shown } : {}) };
  });
}

function savedModel(text: string): RoomModel | undefined {
  try {
    return roomModel(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/** The owner's bot's engine and model name; none clears it, anything else is refused. False when nothing changed. */
export function updateTeamBotModel(roomId: string, owner: string, id: string, value: unknown): boolean {
  const bot = teamBots(roomId).find((each) => each.owner === owner && each.id === id);
  if (!bot) throw new RoomError(404, "not found");
  const model = value === undefined || value === null ? undefined : roomModel(value);
  if (value !== undefined && value !== null && !model) throw new RoomError(400, "bad model");
  if (bot.model?.kind === model?.kind && bot.model?.label === model?.label) return false;
  db().prepare("UPDATE room_bots SET model = ? WHERE room_id = ? AND owner = ? AND id = ?").run(model ? JSON.stringify(model) : null, roomId, owner, id);
  return true;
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
