import { useEffect, useRef } from "react";
import { botAvatarUrlSchema } from "../../shared/bot-avatar";
import { isRoomPortrait } from "../../shared/room-portrait";
import type { Bot } from "@/state/store-types";
import { request } from "./api-request";
import { ConnectionError } from "./error-text";
import { joinedRoomBase, type JoinedView } from "./team-rooms";

// The original attachment and its metadata stay on the bot's own PC.
async function roomPortrait(url: string): Promise<string> {
  if (!botAvatarUrlSchema.safeParse(url).success) throw new Error("Invalid avatar");
  const image = new Image();
  image.src = url;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Cannot preview avatar");
  const side = Math.min(image.naturalWidth, image.naturalHeight);
  ctx.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, 64, 64);
  for (const quality of [0.86, 0.65, 0.42]) {
    const preview = canvas.toDataURL("image/webp", quality);
    if (isRoomPortrait(preview)) return preview;
  }
  throw new Error("Cannot encode avatar");
}

// Retry transport and temporary host failures on the next update. Keep rejected images and older hosts (404) cached.
export const retryPortrait = (error: { status?: number }) =>
  error instanceof ConnectionError || error.status === 408 || error.status === 429 || (error.status ?? 0) >= 500;

/**
 * This PC's Settings photo, as a small copy, for the rooms it joined and the ones it hosts.
 * A joined room keeps it per person; the host keeps one for all its rooms and drops it once Settings changes.
 */
export function useProfilePhotos(rooms: JoinedView[], avatarUrl: string | undefined, hosting: boolean) {
  const jobs = useRef(new Map<string, { source: string }>());
  useEffect(() => {
    const url = avatarUrl || "";
    const active = new Set<string>();
    const post = (key: string, source: string, body: (portrait?: string) => object, skip?: (portrait?: string) => boolean) => {
      active.add(key);
      if (jobs.current.get(key)?.source === source) return;
      const job = { source };
      jobs.current.set(key, job);
      void (async () => {
        const portrait = url ? await roomPortrait(url) : undefined;
        if (jobs.current.get(key) !== job || skip?.(portrait)) return;
        await request(key, { method: "POST", body: JSON.stringify(body(portrait)) });
      })().catch((error: { status?: number }) => {
        if (retryPortrait(error) && jobs.current.get(key) === job) jobs.current.delete(key);
      });
    };
    if (hosting && url) post("/api/room-photos/host", url, (portrait) => ({ source: url, portrait }), (portrait) => !portrait);
    for (const room of rooms) {
      // the host's own other PCs show the host's photo
      if (room.status !== "joined" || room.link !== "live" || room.me.host || !room.state) continue;
      const listed = room.state.people.find((person) => person.id === room.me.id)?.photo;
      if (!url && !listed) continue;
      post(joinedRoomBase(room.roomId) + "/photo", JSON.stringify([url, Boolean(listed)]), (portrait) => ({ portrait }));
    }
    for (const key of jobs.current.keys()) if (!active.has(key)) jobs.current.delete(key);
  }, [rooms, avatarUrl, hosting]);
}

// Only explicit local membership links can publish a face. Names are not identities.
export function useRoomPortraits(rooms: JoinedView[], bots: readonly Bot[]) {
  const jobs = useRef(new Map<string, { source: string }>());
  useEffect(() => {
    const active = new Set<string>();
    for (const room of rooms) {
      if (room.status !== "joined" || room.link !== "live") continue;
      for (const own of room.myBots ?? []) {
        const bot = bots.find((b) => b.id === own.botId);
        const listed = room.state?.teamBots?.find((b) => b.id === own.id && b.owner === room.me.id);
        if (!bot || !listed || bot.hidden) continue;
        const url = bot.avatarCrop !== "mascot" && bot.avatarUrl || "";
        const key = joinedRoomBase(room.roomId) + "/bots/" + own.id + "/look";
        if (!url && !listed.portrait && (bot.mascotStyle ?? undefined) === listed.mascotStyle) continue;
        active.add(key);
        const source = JSON.stringify([bot.id, url, bot.mascotStyle]);
        if (jobs.current.get(key)?.source === source) continue;
        const job = { source };
        jobs.current.set(key, job);
        void (async () => {
          const portrait = url ? await roomPortrait(url) : undefined;
          if (jobs.current.get(key) !== job) return;
          if (portrait === listed.portrait && (bot.mascotStyle ?? undefined) === listed.mascotStyle) return;
          await request(key, { method: "POST", body: JSON.stringify({ portrait }) });
        })().catch((error: { status?: number }) => {
          if (retryPortrait(error) && jobs.current.get(key) === job) jobs.current.delete(key);
        });
      }
    }
    for (const key of jobs.current.keys()) if (!active.has(key)) jobs.current.delete(key);
  }, [rooms, bots]);
}
