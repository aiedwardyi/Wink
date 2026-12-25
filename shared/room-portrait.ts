// Only small, re-encoded previews cross the room boundary. Never a path or URL from another PC.
export const PORTRAIT_BYTES = 4096;
export const PORTRAIT_PREFIX = "data:image/webp;base64,";
export function isRoomPortrait(value: unknown): value is string {
  return typeof value === "string" && value.length <= PORTRAIT_BYTES && value.startsWith(PORTRAIT_PREFIX)
    && /^UklGR[g-v][A-Za-z0-9+/]{9,}={0,2}$/.test(value.slice(PORTRAIT_PREFIX.length));
}

/** Where a PC's own windows load a host bot's photo; the host sends only the version. */
export const roomPhotoUrl = (roomId: string, botId: string, version: string) => `/api/room-photos/${roomId}/${botId}?v=${version}`;
const ROOM_PHOTO_URL = /^\/api\/room-photos\/[\w-]{1,64}\/[\w-]{1,64}\?v=[\w-]{16}$/;
/** A picture a room bot may show: a small copy, or this PC's own address for one. */
export const isRoomBotPicture = (value: unknown): value is string => isRoomPortrait(value) || (typeof value === "string" && ROOM_PHOTO_URL.test(value));
