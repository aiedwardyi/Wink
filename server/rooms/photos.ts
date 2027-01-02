// /api/room-photos/: Settings photos for the People list, as pictures this PC's own windows load.
// The host's photo and its bots' come from its own window; everyone else's from the room they share.
import { z } from "zod";

import { heldBotPhotos, setHostBotPhoto, type PhotoBot } from "./bot-photos.ts";
import type { GuestClient } from "./guest-client.ts";
import { hostPortrait, personPortrait, roomById, roomPeople, setHostPortrait } from "./db.ts";
import { PHOTO_VERSION, portraitBytes, portraitVersion, validPortrait } from "./portrait.ts";

const HOST_BOT = /^\/api\/room-photos\/host\/([\w-]{1,64})$/;
const PHOTO = /^\/api\/room-photos\/([\w-]{1,64})\/([\w-]{1,64})$/;

export type PhotoReply = { status: number; body: unknown } | { status: 200; image: Buffer };

export interface PhotoDeps {
  joined: Pick<GuestClient, "photo">;
  /** This PC's Settings photo path. */
  avatar(): string | undefined;
  /** The host's photo changed: every hosted room's state goes out again. */
  hostChanged(): void;
  bot(id: string): PhotoBot | null | undefined;
  /** One of this PC's bots' photos changed: the rooms it is in get their state again. */
  botChanged(id: string): void;
}

const notFound = { status: 404, body: { error: "not found" } };

/** The host's window: the picture it made and the path it made it from. */
const hostPhotoSchema = z.object({ source: z.string().max(400), portrait: z.string() });

/** A hosted room reads its own rows; a joined one asks its host once per version. */
async function photoBytes(roomId: string, personId: string, version: string, deps: PhotoDeps): Promise<Buffer | null> {
  if (!roomById(roomId)) return deps.joined.photo(roomId, personId, version);
  const portrait = personId === "host" ? hostPortrait(deps.avatar())?.portrait : roomPeople(roomId).some((person) => person.id === personId && person.photo === version) ? personPortrait(roomId, personId) : null;
  return portrait && portraitVersion(portrait) === version ? portraitBytes(portrait) : null;
}

export async function roomPhotoRoute(method: string, path: string, query: URLSearchParams, body: () => Promise<unknown>, deps: PhotoDeps): Promise<PhotoReply | null> {
  if (!path.startsWith("/api/room-photos/")) return null;
  if (path === "/api/room-photos/host") {
    if (method === "GET") return { status: 200, body: { held: heldBotPhotos(deps.bot) } };
    if (method !== "POST") return notFound;
    const sent = hostPhotoSchema.safeParse(await body());
    if (!sent.success || !validPortrait(sent.data.portrait)) return { status: 400, body: { error: "bad portrait" } };
    const { source, portrait } = sent.data;
    // A picture made from a photo Settings no longer shows is stale.
    if (source !== deps.avatar()) return { status: 409, body: { error: "photo changed" } };
    if (setHostPortrait(source, portrait, portraitVersion(portrait))) deps.hostChanged();
    return { status: 200, body: { ok: true } };
  }
  const hostBot = method === "POST" && HOST_BOT.exec(path);
  if (hostBot) {
    const bot = deps.bot(hostBot[1]!);
    if (!bot) return notFound;
    const sent = hostPhotoSchema.safeParse(await body());
    if (!sent.success || !validPortrait(sent.data.portrait)) return { status: 400, body: { error: "bad portrait" } };
    if (setHostBotPhoto(bot, sent.data.source, sent.data.portrait)) deps.botChanged(bot.id);
    return { status: 200, body: { ok: true } };
  }
  const route = PHOTO.exec(path);
  const version = query.get("v") ?? "";
  if (!route || method !== "GET" || !PHOTO_VERSION.test(version)) return notFound;
  const image = await photoBytes(route[1]!, route[2]!, version, deps);
  return image ? { status: 200, image } : notFound;
}
