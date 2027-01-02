// Small copies of this PC's own bots' photos, for the groups it hosts: the group state names only each version.
import { botPhotoUrl } from "../../shared/bot-avatar.ts";
import { hasTable, makeTable } from "../lazy-table.ts";
import type { BotRecord } from "../store.ts";
import { roomsDatabase } from "./db.ts";
import { portraitVersion } from "./portrait.ts";

export type PhotoBot = Pick<BotRecord, "id" | "hidden" | "avatarUrl" | "avatarCrop">;

/** The table is made at the first photo, so a drive with no room left still runs the groups. */
const photos = () => (hasTable(roomsDatabase(), "host_bot_photos") ? roomsDatabase() : undefined);

/** A bot's photo, only while the bot still shows the picture it was made from. */
export function hostBotPhoto(bot: PhotoBot): { portrait: string; v: string } | null {
  const source = bot.hidden ? undefined : botPhotoUrl(bot);
  if (!source) return null;
  return (photos()?.prepare("SELECT portrait, v FROM host_bot_photos WHERE bot_id = ? AND source = ?").get(bot.id, source) as { portrait: string; v: string } | undefined) ?? null;
}

/** The picture each bot's copy was made from, for the bots whose photo of now has one. */
export function heldBotPhotos(bot: (id: string) => PhotoBot | null | undefined): Record<string, string> {
  const rows = (photos()?.prepare("SELECT bot_id, source FROM host_bot_photos").all() ?? []) as Array<{ bot_id: string; source: string }>;
  return Object.fromEntries(rows.flatMap((row) => {
    const shown = bot(row.bot_id);
    return shown && !shown.hidden && botPhotoUrl(shown) === row.source ? [[row.bot_id, row.source]] : [];
  }));
}

/** False when nothing changed. The window can send a new photo before the bot's change is saved, so the shown one stays beside it. */
export function setHostBotPhoto(bot: PhotoBot, source: string, portrait: string): boolean {
  const v = portraitVersion(portrait);
  const database = makeTable(roomsDatabase(), "host_bot_photos", "bot_id TEXT NOT NULL, source TEXT NOT NULL, portrait TEXT NOT NULL, v TEXT NOT NULL, PRIMARY KEY (bot_id, source)");
  database.prepare("DELETE FROM host_bot_photos WHERE bot_id = ? AND source NOT IN (?, ?)").run(bot.id, source, botPhotoUrl(bot) ?? source);
  return database.prepare("INSERT INTO host_bot_photos (bot_id, source, portrait, v) VALUES (?, ?, ?, ?) ON CONFLICT(bot_id, source) DO UPDATE SET portrait = excluded.portrait, v = excluded.v WHERE v <> excluded.v")
    .run(bot.id, source, portrait, v).changes > 0;
}
