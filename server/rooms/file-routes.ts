// Room files over HTTP: the door's file actions for guests, and /api/rooms/ for
// the host (local only). Callers do the ACL; ids resolve only inside one room.
import { rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";

import { groupPictureRoom } from "../../shared/group-picture.ts";
import { postedFiles } from "../../shared/room-media.ts";
import { isVisitorId } from "../../shared/visitors.ts";
import { attachmentExists, ATTACHMENTS_DIR } from "../attachments.ts";
import { json, readBody } from "../http-helpers.ts";
import { sendJson, serveSharedPage } from "../linked-files.ts";
import { isRelayRequest } from "../phone-relay/via.ts";
import type { Store } from "../store.ts";
import type { HostedGroup } from "./asks.ts";
import { committedRoomText, roomEntry, roomMediaEntries, type RoomFile } from "./db.ts";
import { broadcastDoorDeleted, doorEntry, guestEntry } from "./door-streams.ts";
import { deletedRoomFiles, deleteRoomFile, listRoomFiles, roomFile, roomFilePath, roomFilesState, saveRoomFile, serveRoomFile } from "./files.ts";
import { moveRoomFiles, roomFilesFolder } from "./files-folder.ts";
import { mediaThumb } from "./media-thumb.ts";
import { screenRow } from "./mirror.ts";
import { hostedSend } from "./send.ts";
import { rowLinks, unlinkRoomFile } from "./shared-links.ts";
import { readable } from "./visitor-lines.ts";

export type FileAction = "upload" | "download" | "preview";

/** `/rooms/:roomId/files`, `.../files/:fileId`, `.../files/:fileId/preview`. */
export const FILE_PATH = /^\/rooms\/([\w-]{1,64})\/files(?:\/([A-Za-z0-9_-]{24})(\/preview|\/thumb)?)?$/;

export const fileAction = (match: RegExpExecArray): FileAction => (match[3] ? "preview" : match[2] ? "download" : "upload");

const LINGER_BYTES = 64 * 1024 ** 2;
const LINGER_MS = 10_000;

/** Unposted uploads and the group picture have no line in the member's history. */
export function memberMedia(res: ServerResponse, url: URL, group: HostedGroup, store: Pick<Store, "messagesFor">) {
  const links = new Map(store.messagesFor(group.threadId).flatMap(row => row.roomEntryId && row.roomLinks
    ? rowLinks(row, row.roomLinks).map(line => [line.id, line.links] as const) : []));
  const before = Number(url.searchParams.get("before"));
  const entries = roomMediaEntries(group.hosted.roomId, 0, Number.isSafeInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER, [...links.keys()]);
  return postedFiles(Array.from(entries, entry => ({ ...guestEntry(res, doorEntry(readable(entry))), links: links.get(entry.id) })));
}

export function reply(res: ServerResponse, status: number, body: unknown, unread?: IncomingMessage): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...(unread ? { connection: "close", "content-length": Buffer.byteLength(text) } : {}) });
  if (!unread) return void res.end(text);
  // Closing on unread upload bytes resets the socket, and the client can lose this reply with it.
  res.write(text);
  let left = LINGER_BYTES;
  const timer = setTimeout(() => res.destroy(), LINGER_MS);
  const done = () => {
    clearTimeout(timer);
    if (!res.destroyed && !res.writableEnded) res.end();
  };
  unread.on("data", (chunk: Buffer) => {
    if ((left -= chunk.length) < 0) res.destroy();
  });
  unread.once("end", done).once("close", done);
}

/** Upload, download or preview for one room member: "host" or a person id. `match` is FILE_PATH's. */
export async function fileRoute(match: RegExpExecArray, req: IncomingMessage, res: ServerResponse, url: URL, roomId: string, owner: string, still?: () => boolean, media = true): Promise<void> {
  const action = fileAction(match);
  if (action !== "upload") {
    try {
      if (match[3] === "/thumb") {
        const file = roomFile(roomId, match[2]!);
        const png = file && await mediaThumb(file, roomFilePath(roomId, file.id));
        if (png && still?.() && roomFile(roomId, file!.id)) reply(res, 200, { png: png.toString("base64") });
        else reply(res, 404, { error: "not found" });
      } else if (!(await serveRoomFile(req, res, roomId, match[2]!, action === "preview"))) reply(res, 404, { error: "not found" });
    } catch { reply(res, 503, { error: "room files folder is unavailable" }); }
    return;
  }
  try {
    const file = await saveRoomFile(req, roomId, { owner, name: url.searchParams.get("name"), uploadId: url.searchParams.get("uploadId"), still, media, any: true });
    reply(res, 200, { file });
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === undefined) throw error;
    // The rest of a refused body may still be on its way.
    reply(res, status, { error: (error as Error).message }, req.readableEnded ? undefined : req);
  }
}

export const sameFiles = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, at) => id === b[at]);

export const fileIdsOf = (value: unknown): string[] | null =>
  value === undefined ? [] : Array.isArray(value) && value.every((id) => typeof id === "string") ? value : null;

const SEND_ID = /^[A-Za-z0-9_-]{16,80}$/;
const HOST_ROUTE = /^\/api\/rooms\/([\w-]{1,64})\/(send|files(?:\/[A-Za-z0-9_-]{24}(?:\/preview)?)?)$/;
/** `.../files/:fileId/page`, then the same with the grant it redirects to and the page's place among those it brought. */
const PAGE_ROUTE = /^\/api\/rooms\/([\w-]{1,64})\/files\/([A-Za-z0-9_-]{24})\/page(?:\/[^/]+(?:\/.*)?)?$/;

type FileStore = Pick<Store, "groups" | "messagesFor" | "patchMessage" | "patchGroup">;

export async function removeSharedFile(store: FileStore, group: HostedGroup, id: string): Promise<void> {
  const { roomId } = group.hosted;
  await deleteRoomFile(roomId, id);
  if (group.picture === id) store.patchGroup(group.id, { picture: undefined });
  const marked = (files: readonly RoomFile[]) => files.map((each) => each.id === id ? { ...each, deleted: true } : each);
  for (const message of store.messagesFor(group.threadId)) {
    if (message.noteType === "visitor") {
      // its files stand in the log alone: an empty patch shows the row anew
      if (screenRow(message).roomFiles?.some((each) => each.id === id)) store.patchMessage(group.threadId, message.id, {});
      continue;
    }
    if (message.roomCopies?.some((each) => each.id === id)) store.patchMessage(group.threadId, message.id, { roomCopies: marked(message.roomCopies) });
    const legacy = message.kind === "screen" && !message.roomFiles ? message.image : undefined;
    const files = message.roomFiles ?? (legacy && message.roomEntryId
      ? roomEntry(roomId, message.roomEntryId)?.files : undefined);
    if (!files?.some((each) => each.id === id)) continue;
    if (legacy && attachmentExists(legacy)) rmSync(join(ATTACHMENTS_DIR, legacy), { force: true });
    store.patchMessage(group.threadId, message.id, {
      roomFiles: marked(files),
      ...(message.kind === "screen" ? { image: undefined, hasImage: false } : {}),
    });
  }
  unlinkRoomFile(store, group, id);
  broadcastDoorDeleted(roomId, [id], deletedRoomFiles(roomId).count);
}

/** The host's side: upload, download, preview, and a send that carries files. False when the path isn't ours. */
export async function hostFileRoute(
  req: IncomingMessage, res: ServerResponse, method: string, url: URL, deps: { store: FileStore; hostName?: () => string; botCaller: boolean; holder?: string },
): Promise<boolean> {
  if (url.pathname === "/api/room-files-folder") {
    if (isRelayRequest(req)) reply(res, 403, { error: "forbidden" });
    else {
      try {
        if (method === "GET") reply(res, 200, roomFilesFolder());
        else if (method === "PUT") reply(res, 200, await moveRoomFiles((await readBody(req))?.path));
        else reply(res, 404, { error: "not found" });
      } catch { reply(res, 503, { error: "room files folder is unavailable" }); }
    }
    return true;
  }
  if (!url.pathname.startsWith("/api/rooms/")) return false;
  const state = /^\/api\/rooms\/([\w-]{1,64})\/files-state$/.exec(url.pathname);
  if (state) {
    if (method !== "GET" || !deps.store.groups.some((group) => group.hosted?.roomId === state[1])) reply(res, 404, { error: "not found" });
    else {
      const seen = url.searchParams.get("seen") ?? "";
      reply(res, 200, roomFilesState(state[1]!, /^\d{1,15}$/.test(seen) ? Number(seen) : undefined));
    }
    return true;
  }
  const page = PAGE_ROUTE.exec(url.pathname);
  if (page) {
    const shared = method === "GET" && !deps.botCaller && deps.store.groups.some((candidate) => candidate.hosted?.roomId === page[1]) ? roomFile(page[1]!, page[2]!) : null;
    if (!shared) sendJson(res, 404, { error: "not found" });
    else await serveSharedPage(req, res, page[1]!, shared, roomFilePath(page[1]!, shared.id), deps.holder).catch(() => sendJson(res, 404, { error: "not found" }));
    return true;
  }
  const route = HOST_ROUTE.exec(url.pathname);
  const roomId = route?.[1];
  const group = roomId ? deps.store.groups.find((candidate) => candidate.hosted?.roomId === roomId) : undefined;
  const file = route?.[2] === "send" ? null : FILE_PATH.exec(url.pathname.slice("/api".length));
  const action = file ? fileAction(file) : "send";
  if (!group && file && roomId && (action === "upload" || action === "preview")) {
    const local = deps.store.groups.find(candidate => !candidate.hosted && !candidate.dm && groupPictureRoom(candidate) === roomId);
    if (local && !deps.botCaller && (action === "upload" ? method === "POST" : method === "GET" && local.picture === file[2])) {
      await fileRoute(file, req, res, url, roomId, "host");
      return true;
    }
  }
  if (file && group && (method === "DELETE" || (method === "GET" && !file[2]))) {
    try {
      const list = listRoomFiles(roomId!, deps.hostName?.() ?? "The host");
      const kept = deps.botCaller ? list.files.filter((each) => isVisitorId(each.owner)) : [];
      if (method === "GET") reply(res, 200, kept.length ? { ...list, files: list.files.filter((each) => !kept.includes(each)) } : list);
      else if (!file[2] || file[3] || kept.some((each) => each.id === file[2])) reply(res, 404, { error: "not found" });
      else {
        await removeSharedFile(deps.store, group as HostedGroup, file[2]);
        reply(res, 200, { ok: true });
      }
    } catch { reply(res, 503, { error: "room files folder is unavailable" }); }
    return true;
  }
  if (!route || !group || method !== (action === "upload" || action === "send" ? "POST" : "GET")) {
    reply(res, 404, { error: "not found" });
    return true;
  }
  if (deps.botCaller) {
    reply(res, 403, { error: "forbidden" });
    return true;
  }
  if (file) {
    await fileRoute(file, req, res, url, roomId!, "host");
    return true;
  }
  try {
    const body = await readBody(req);
    const text = body?.text ?? "";
    const replyToId = body?.replyToId;
    const sendId = body?.sendId;
    const fileIds = fileIdsOf(body?.fileIds);
    if (typeof text !== "string" || !fileIds || (replyToId !== undefined && typeof replyToId !== "string") || (sendId !== undefined && (typeof sendId !== "string" || !SEND_ID.test(sendId)))) {
      json(res, 400, { error: "bad request" });
      return true;
    }
    const earlier = sendId ? deps.store.messagesFor(group.threadId).find((message) => message.sendId === sendId && message.author?.kind === "host") : undefined;
    const entry = earlier?.roomEntryId ? roomEntry(roomId!, earlier.roomEntryId) : null;
    if (earlier && (!entry || entry.text !== committedRoomText("host", text) || entry.replyToId !== replyToId || !sameFiles((entry.files ?? []).map((f) => f.id), fileIds))) {
      json(res, 409, { error: "sendId was used for another message" });
    } else {
      json(res, 200, { entry: doorEntry(entry ?? hostedSend(group as HostedGroup, { kind: "host" }, text, replyToId, sendId, fileIds).entry) });
    }
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === undefined) throw error;
    json(res, status, { error: (error as Error).message });
  }
  return true;
}
