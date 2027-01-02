// The files of a guest: what they may bring into a group, and which of its files they may open.
import { randomBytes } from "node:crypto";
import { statfs } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { dirname } from "node:path";

import { VISITOR_DOOR, VISITOR_FILE_BYTES, VISITOR_MEDIA_BYTES, VISITOR_SENDS, visitorFileMax, type VisitorFile } from "../../shared/visitors.ts";
import { oneLineName } from "../../shared/room-routing.ts";
import { steadyNow } from "../../shared/steady-time.ts";
import { roomEntriesWithFile, type RoomFile } from "./db.ts";
import { roomFilesRoot } from "./files-folder.ts";
import { saveRoomFile, visitorFileBytes } from "./files.ts";
import { shownPicture } from "./visitor-pictures.ts";
import { hideFolders } from "./visitor-paths.ts";
import { mayRead, visitorById, type Visitor } from "./visitors.ts";

/** Android asks for a download twice. */
export const ADDRESS_MS = 2 * 60_000;
/** A player asks again with every jump, also after a long pause. */
const PLAY_MS = 6 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const DAY_BYTES = 3 * 1024 ** 3;
/** Photos and PDFs up to here come in on a nearly full drive too. */
const SMALL_DAY_BYTES = 500 * 1024 ** 2;
const DISK_LEFT_BYTES = 10 * 1024 ** 3;
const AT_ONCE = 3;
/** A phone's largest photo has 50 million; a window needs four bytes for each. */
const PIXELS = 64 * 1024 ** 2;
const ENDINGS = {
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/gif": ["gif"],
  "image/webp": ["webp"],
  "application/pdf": ["pdf"],
  "video/mp4": ["mp4", "m4v", "m4a", "3gp"],
  "video/quicktime": ["mov"],
  "video/x-m4v": ["m4v"],
  "video/webm": ["webm", "mkv"],
  "audio/mp4": ["m4a"],
  "audio/mpeg": ["mp3"],
  "audio/wav": ["wav"],
} satisfies Record<(typeof VISITOR_SENDS)[number], string[]>;

const bringing = new Set<{ visitor: Visitor; bytes: number }>();
const addresses = new Map<string, { visitor: string; file: string; until: number; play?: true }>();

export const visitorFile = ({ id, name, type, bytes, deleted }: RoomFile): VisitorFile => ({ id, name: hideFolders(oneLineName(name)), type, bytes, ...(deleted ? { deleted: true } : {}) });

/** With everything on its way counted as if it were still to come. */
async function driveHolds(): Promise<boolean> {
  const root = roomFilesRoot();
  const { bavail, bsize } = await statfs(root).catch(() => statfs(dirname(root)));
  return bavail * bsize - [...bringing].reduce((sum, each) => sum + each.bytes, 0) >= DISK_LEFT_BYTES;
}

/** Null when this guest or the group's guests have brought enough for now. */
export async function takeVisitorFile(req: IncomingMessage, visitor: Visitor, name: string, still: () => boolean): Promise<VisitorFile | null> {
  const { roomId } = visitor;
  const bytes = Math.min(Number(req.headers["content-length"] ?? VISITOR_MEDIA_BYTES), VISITOR_MEDIA_BYTES);
  const now = [...bringing];
  const day = visitorFileBytes(roomId, steadyNow() - DAY_MS) + now.reduce((sum, each) => sum + (each.visitor.roomId === roomId ? each.bytes : 0), 0);
  if (now.filter((each) => each.visitor.id === visitor.id).length >= AT_ONCE || day + bytes > DAY_BYTES) return null;
  const mine = { visitor, bytes };
  bringing.add(mine);
  try {
    if ((bytes > VISITOR_FILE_BYTES || day + bytes > SMALL_DAY_BYTES) && !(await driveHolds())) return null;
    return visitorFile(await saveRoomFile(req, roomId, {
      owner: visitor.id,
      name,
      uploadId: randomBytes(18).toString("base64url"),
      still,
      only: { endings: ENDINGS, max: (type = "video/mp4") => visitorFileMax(type), pixels: PIXELS },
    }));
  } finally {
    bringing.delete(mine);
  }
}

/** The room's file as a line this guest may read carries it. */
export const carriedFile = (visitor: Visitor, id: string): RoomFile | undefined =>
  roomEntriesWithFile(visitor.roomId, id, visitor.since).filter((entry) => mayRead(visitor, entry)).flatMap((entry) => entry.files!).find((file) => file.id === id) ?? shownPicture(visitor, id);

export const mayOpen = (visitor: Visitor, id: string): RoomFile | undefined => {
  const file = carriedFile(visitor, id);
  return file?.deleted ? undefined : file;
};

/** A browser downloads by an address, and an address must not hold the key. */
export function fileAddress(visitor: Visitor, id: string, play = false): string | null {
  if (!mayOpen(visitor, id)) return null;
  const now = steadyNow();
  for (const [token, { until }] of addresses) if (until <= now) addresses.delete(token);
  const held = play && [...addresses].find(([, each]) => each.play && each.visitor === visitor.id && each.file === id)?.[0];
  const token = held || randomBytes(32).toString("base64url");
  addresses.set(token, { visitor: visitor.id, file: id, until: now + (play ? PLAY_MS : ADDRESS_MS), ...(play ? { play } : {}) });
  return `${VISITOR_DOOR}get/${token}`;
}

export function addressed(token: string): { visitor: Visitor; file: RoomFile } | null {
  const address = addresses.get(token);
  const visitor = address && address.until > steadyNow() ? visitorById(address.visitor) : null;
  const file = visitor && mayOpen(visitor, address!.file);
  return file ? { visitor, file } : null;
}
