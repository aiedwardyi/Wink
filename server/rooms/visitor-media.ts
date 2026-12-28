import { VISITOR_PAGE_LINES, VISITOR_PICTURES, type VisitorMedia, type VisitorMediaKind, type VisitorMediaRow } from "../../shared/visitors.ts";
import { roomMediaEntries, type RoomFile } from "./db.ts";
import { roomFile, roomFilePath } from "./files.ts";
import { mayOpen, visitorFile } from "./visitor-files.ts";
import { pictureLines, shownPictures } from "./visitor-pictures.ts";
import { mayRead, type Visitor } from "./visitors.ts";

export type VisitorBridge = () => { url: string; token: string } | null;

const photos = (file: RoomFile) => (VISITOR_PICTURES as readonly string[]).includes(file.type) || file.type.startsWith("video/");

function* rowsFor(visitor: Visitor, before: number, kind?: VisitorMediaKind) {
  const { roomId, since } = visitor;
  for (const entry of roomMediaEntries(roomId, since, before, pictureLines(roomId))) {
    if (!mayRead(visitor, entry)) continue;
    const files = [...(entry.files ?? []), ...shownPictures(roomId, entry)]
      .filter((file) => !file.deleted && (!kind || photos(file) === (kind === "photos")));
    if (files.length) yield { seq: entry.seq, at: entry.at, files: files.map(visitorFile) };
  }
}

export function hasMedia(visitor: Visitor): boolean {
  for (const row of rowsFor(visitor, Number.MAX_SAFE_INTEGER)) if (row.files.length) return true;
  return false;
}

export function visitorMedia(visitor: Visitor, kind: VisitorMediaKind, before = Number.MAX_SAFE_INTEGER): VisitorMedia {
  const rows: VisitorMediaRow[] = [];
  for (const row of rowsFor(visitor, before, kind)) {
    if (rows.length === VISITOR_PAGE_LINES) return { rows, more: true };
    rows.push(row);
  }
  return { rows, more: false };
}

export async function visitorThumb(visitor: Visitor, id: string, bridge?: ReturnType<VisitorBridge>) {
  const file = mayOpen(visitor, id);
  if (!bridge || !file || !(VISITOR_PICTURES as readonly string[]).includes(file.type) || !roomFile(visitor.roomId, id)) return;
  const response = await fetch(`${bridge.url}/v1/guest/thumb`, {
    method: "POST", headers: { authorization: `Bearer ${bridge.token}` }, redirect: "error",
    body: JSON.stringify({ path: roomFilePath(visitor.roomId, id) }),
  });
  return response.ok ? Buffer.from(await response.arrayBuffer()) : undefined;
}
