// The one check every room picture passes: teammates' bots and people's Settings photos.
import { createHash } from "node:crypto";

import { isRoomPortrait, PORTRAIT_PREFIX } from "../../shared/room-portrait.ts";

/** Only a 64 px square WebP with no animation: anything else could be a tracker or a large file in disguise. */
export function validPortrait(value: unknown): value is string {
  if (!isRoomPortrait(value)) return false;
  const b = Buffer.from(value.slice(PORTRAIT_PREFIX.length), "base64");
  if (b.length < 30 || b.toString("latin1", 0, 4) !== "RIFF" || b.readUInt32LE(4) !== b.length - 8 || b.toString("latin1", 8, 12) !== "WEBP") return false;
  const kind = b.toString("latin1", 12, 16);
  if (kind === "VP8 ") return !(b[20]! & 1) && b.toString("hex", 23, 26) === "9d012a" && b.readUInt16LE(26) === 64 && b.readUInt16LE(28) === 64;
  return kind === "VP8X" && !(b[20]! & 2) && b.readUIntLE(24, 3) === 63 && b.readUIntLE(27, 3) === 63;
}

/** A short name for one picture: the group frame carries this, never the picture. */
export const portraitVersion = (portrait: string): string => createHash("sha256").update(portrait).digest("base64url").slice(0, 16);

export const PHOTO_VERSION = /^[\w-]{16}$/;

export const portraitBytes = (portrait: string): Buffer => Buffer.from(portrait.slice(PORTRAIT_PREFIX.length), "base64");
