// The files of a guest: what they may bring into a group, and which of its files they may open.
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";

import { VISITOR_DOOR, VISITOR_FILE_BYTES, VISITOR_SENDS, type VisitorFile } from "../../shared/visitors.ts";
import { roomEntriesWithFile, type RoomFile } from "./db.ts";
import { saveRoomFile, visitorFileBytes } from "./files.ts";
import { shownPicture } from "./visitor-pictures.ts";
import { mayRead, visitorById, type Visitor } from "./visitors.ts";

/** Android asks for a download twice. */
const ADDRESS_MS = 2 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const DAY_BYTES = 500 * 1024 ** 2;
const AT_ONCE = 3;
/** A phone's largest photo has 50 million; a window needs four bytes for each. */
const PIXELS = 64 * 1024 ** 2;
const ENDINGS = {
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/gif": ["gif"],
  "image/webp": ["webp"],
  "application/pdf": ["pdf"],
} satisfies Record<(typeof VISITOR_SENDS)[number], string[]>;

const bringing = new Set<{ visitor: Visitor; bytes: number }>();
const addresses = new Map<string, { visitor: string; file: string; until: number }>();

export const visitorFile = ({ id, name, type, bytes, deleted }: RoomFile): VisitorFile => ({ id, name, type, bytes, ...(deleted ? { deleted: true } : {}) });

/** Null when this guest or the group's guests have brought enough for now. */
export async function takeVisitorFile(req: IncomingMessage, visitor: Visitor, name: string, still: () => boolean): Promise<VisitorFile | null> {
  const { roomId } = visitor;
  const bytes = Number(req.headers["content-length"] ?? VISITOR_FILE_BYTES);
  const now = [...bringing];
  const day = visitorFileBytes(roomId, Date.now() - DAY_MS) + now.reduce((sum, each) => sum + (each.visitor.roomId === roomId ? each.bytes : 0), 0);
  if (now.filter((each) => each.visitor.id === visitor.id).length >= AT_ONCE || day + Math.min(bytes, VISITOR_FILE_BYTES) > DAY_BYTES) return null;
  const mine = { visitor, bytes };
  bringing.add(mine);
  try {
    return visitorFile(await saveRoomFile(req, roomId, {
      owner: visitor.id,
      name: name.replace(/\p{Default_Ignorable_Code_Point}/gu, ""),
      uploadId: randomBytes(18).toString("base64url"),
      still,
      only: { endings: ENDINGS, max: VISITOR_FILE_BYTES, pixels: PIXELS },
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
export function fileAddress(visitor: Visitor, id: string): string | null {
  if (!mayOpen(visitor, id)) return null;
  const now = Date.now();
  for (const [token, { until }] of addresses) if (until <= now) addresses.delete(token);
  const token = randomBytes(32).toString("base64url");
  addresses.set(token, { visitor: visitor.id, file: id, until: now + ADDRESS_MS });
  return `${VISITOR_DOOR}get/${token}`;
}

export function addressed(token: string): { visitor: Visitor; file: RoomFile } | null {
  const address = addresses.get(token);
  const visitor = address && address.until > Date.now() ? visitorById(address.visitor) : null;
  const file = visitor && mayOpen(visitor, address!.file);
  return file ? { visitor, file } : null;
}
