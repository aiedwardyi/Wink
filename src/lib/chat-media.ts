// What a chat's messages hand over as pictures and files: the Media tab's live tail and the server's index of a whole chat.
import { decodeHref, localFilePath } from "../../shared/markdown-file-target.ts";
import { markdownImages, markdownPictureTargets, savedPictureName, spacedLinks } from "../../shared/markdown-pictures.ts";
import { fromTeammate } from "../../shared/room-routing.ts";

import { attachmentBasename, attachmentImageUrl, pictureOriginal, savedPictureUrl, splitAttachedImages } from "./composer-attachments.ts";
import { isShownMessage } from "./shown-message.ts";

export type ShowKind = "image" | "pdf" | "page";

const KINDS = new Map<string, ShowKind>([["png", "image"], ["jpg", "image"], ["jpeg", "image"], ["gif", "image"], ["webp", "image"], ["svg", "image"], ["pdf", "pdf"], ["html", "page"], ["htm", "page"]]);

export function showKind(path: string): ShowKind | null {
  const name = path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? KINDS.get(name.slice(dot + 1).toLowerCase()) ?? null : null;
}

export const showName = (path: string) => path.split(/[\\/]/).pop() ?? path;

/** A room this PC hosts, as its own routes serve it. */
export const hostRoomBase = (roomId: string) => `/api/rooms/${roomId}`;

export const roomFileUrl = (base: string, file: { id: string }, preview: boolean) => `${base}/files/${file.id}${preview ? "/preview" : ""}`;

const PICTURE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** Where a room's file opens; a page and a drawing have their own address there. */
export const sharedFileUrl = (base: string, file: { id: string; name: string; type: string }) =>
  isRoomPicture(file) ? roomFileUrl(base, file, true) : file.type === "text/plain" && /\.(html?|svg)$/i.test(file.name) ? `${roomFileUrl(base, file, false)}/page` : roomFileUrl(base, file, false);

export const isRoomPicture = (file: { type: string }) => PICTURE_TYPES.has(file.type);

/** A drawing is text to the room, and a picture to whoever sees it. */
export const isRoomImage = (file: { name: string; type: string }) => isRoomPicture(file) || file.type === "text/plain" && /\.svg$/i.test(file.name);

/** `row` is the tapped line, for a path that two PCs' bots linked. */
export function linkedFileSrc(threadId: string, filePath: string, row?: string): string {
  return `/api/threads/${encodeURIComponent(threadId)}/linked-file?path=${encodeURIComponent(filePath)}${row ? `&row=${encodeURIComponent(row)}` : ""}`;
}

/** The file the server opened for `path`: a link's text alone cannot tell a line number or a section from the end of a name. */
export function openedPath(res: Response, path: string): string {
  const opened = res.headers.get("x-file-path");
  return opened ? decodeHref(opened) : path;
}

/** The same file from the owner's PC whose bot linked it. Only a tap may lead here, since every read asks that PC. */
export const elsewhereSrc = (threadId: string, filePath: string, deviceId: string, row?: string): string => `${linkedFileSrc(threadId, filePath, row)}&elsewhere=${encodeURIComponent(deviceId)}`;

/** The PC an `elsewhereSrc` leads to; a phone's has that PC's own address in front. */
export const elsewhereOf = (src?: string): string | null => src && /^(https:\/\/[^/]+)?\/api\/threads\//.test(src) ? new URLSearchParams(src.split("?")[1]).get("elsewhere") : null;

export const rowOf = (src?: string): string | undefined => new URLSearchParams(src?.split("?")[1]).get("row") ?? undefined;

const LINK = /\]\(\s*(?:<([^<>\n]+)>|((?:(?!\]\()[^\s)])+)(?=\s*[)"']))/g;
const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;

/** Absolute local file links a bot reply hands over, in order. */
export function localLinks(text: string): string[] {
  const paths: string[] = [];
  for (const match of spacedLinks(text).replace(CODE, "").matchAll(LINK)) {
    const path = localFilePath(match[1] ?? match[2]);
    if (path) paths.push(path);
  }
  return paths;
}

export interface MediaMessage {
  pictures?: Record<string, string>;
  role: string;
  kind: string;
  text?: string;
  image?: string;
  summarized?: boolean;
  /** a hosted room's line: who wrote it */
  author?: { kind: string; owner?: string };
  /** what a hosted room keeps for this message */
  roomFiles?: ReadonlyArray<{ id: string; name: string; type: string; bytes: number; deleted?: boolean }>;
  roomCopies?: MediaMessage["roomFiles"];
  /** the room's copies of files the line links */
  roomLinks?: Readonly<Record<string, { id: string; name: string; type: string; bytes: number }>>;
}

/** a: an uploaded picture, s: a saved picture that has its own name, u: a picture URL, l: a linked local file, f: a file the user attached, r: a hosted room's other file, by its URL. */
export interface MediaRef {
  original?: string;
  kind: "a" | "s" | "u" | "l" | "f" | "r";
  name: string;
  /** the URL or path; empty for `a`, whose name is its address */
  ref: string;
  /** bytes, from an attached file's tag */
  size?: number;
  /** a room file's sniffed type, which knows a clip its name doesn't */
  type?: string;
}

/** The key the Media tab dedupes on: the picture's or file's URL, or an attached file's path. */
export function mediaKey(threadId: string, { kind, name, ref }: MediaRef): string {
  return kind === "a" ? `/api/attachments/${encodeURIComponent(name)}` : kind === "l" ? linkedFileSrc(threadId, ref) : ref;
}

// react-markdown's defaultUrlTransform, plus the transcript's own rule that only http(s) carries a scheme.
function safeImageUrl(url: string): boolean {
  const colon = url.indexOf(":");
  const relative = colon === -1 || ["/", "?", "#"].some((mark) => { const at = url.indexOf(mark); return at !== -1 && colon > at; });
  if (!relative && !/^(https?|ircs?|mailto|xmpp)$/i.test(url.slice(0, colon))) return false;
  return !/^[a-z][a-z\d+.-]*:/i.test(url) || /^https?:\/\//i.test(url);
}

/** One message's pictures, then its files, in the order the chat shows them. `roomId`: the room a hosted group's messages keep their files in. */
export function messageRefs(message: MediaMessage, roomId?: string): MediaRef[] {
  if (!isShownMessage(message)) return [];
  // a path a teammate's bot named is on its own PC
  const refs = ownRefs(message, roomId).filter((ref) => ref.kind !== "l" || !fromTeammate(message.author));
  const files = message.roomFiles?.filter((file) => !file.deleted) ?? [];
  // this PC's own bot's links are listed above, by their path
  const linked = fromTeammate(message.author) ? Object.values(message.roomLinks ?? {}) : [];
  if (!roomId || !(files.length + linked.length)) return refs;
  const base = hostRoomBase(roomId);
  const pictures = files.filter(isRoomImage).map((file): MediaRef => ({ kind: "u", name: file.name, ref: sharedFileUrl(base, file) }));
  const others = files.filter((file) => !isRoomImage(file)).map((file): MediaRef => ({ kind: "r", name: file.name, ref: sharedFileUrl(base, file), size: file.bytes, type: file.type }));
  const copies = linked.map((file): MediaRef => ({ kind: isRoomImage(file) ? "u" : "r", name: file.name, ref: sharedFileUrl(base, file), size: file.bytes, type: file.type }));
  return [...pictures, ...refs, ...others, ...copies];
}

/** A private file or a stray tag with the same name makes the order ambiguous. */
export function roomCopy<T extends { name: string }>(files: readonly T[], file: T, copies: MediaMessage["roomCopies"]) {
  const tags = files.filter((each) => each.name === file.name);
  const kept = copies?.filter((each) => each.name === file.name);
  return kept?.length === tags.length ? kept[tags.indexOf(file)] : undefined;
}

function ownRefs(message: MediaMessage, roomId?: string): MediaRef[] {
  const refs: MediaRef[] = [];
  const attached = (path: string, name = attachmentBasename(path)) => {
    const url = attachmentImageUrl(path);
    if (url) refs.push(name === attachmentBasename(path) ? { kind: "a", name, ref: "" } : { kind: "s", name, ref: url });
  };
  if (message.image) attached(message.image);
  if (message.kind !== "text" || !message.text) return refs;
  const { text } = message;
  if (message.role === "user") {
    const { images, names, originals, files } = splitAttachedImages(text);
    images.forEach((path) => {
      const original = originals?.get(path);
      const ref = original && attachmentImageUrl(path);
      if (ref) refs.push({ kind: "s", name: names[path]!, ref, original });
      else attached(path, names[path]);
    });
    for (const file of files) {
      if (roomId && showKind(file.path) === "pdf") {
        const copy = roomCopy(files, file, message.roomCopies);
        if (copy?.deleted) continue;
        if (copy) {
          refs.push({ kind: "r", name: copy.name, ref: sharedFileUrl(hostRoomBase(roomId), copy), size: copy.bytes, type: copy.type });
          continue;
        }
      }
      const saved = savedPictureUrl(file);
      refs.push(saved ? { kind: "s", name: file.name, ref: saved, original: pictureOriginal(file) } : { kind: "f", name: file.name, ref: file.path, size: file.size });
    }
    return refs;
  }
  if (message.pictures) {
    const savedPaths = new Set<string>();
    for (const { href, image, alt } of markdownPictureTargets(text)) {
      const saved = savedPictureName(message.pictures, href);
      if (!saved) {
        if (image) addImage(refs, href, alt ?? "");
        continue;
      }
      const path = localFilePath(href);
      if (path) savedPaths.add(path);
      const name = showName(path ?? decodeHref(href.replace(/[#?].*$/, ""))) || alt || saved;
      refs.push({ kind: "s", name, ref: `/api/attachments/${saved}` });
    }
    for (const path of localLinks(text)) {
      if (!savedPaths.has(path)) addLocalLink(refs, path);
    }
    return refs;
  }
  for (const [url, alt] of markdownImages(text, true)) addImage(refs, url, alt);
  for (const path of localLinks(text)) addLocalLink(refs, path);
  return refs;
}

function addImage(refs: MediaRef[], url: string, alt: string): void {
  if (!url || !safeImageUrl(url)) return;
  const [path = "", query] = url.split(/[?#]/);
  const name = attachmentBasename(path.endsWith("/linked-file") ? new URLSearchParams(query).get("path") ?? path : path);
  refs.push({ kind: "u", name: name || alt || url, ref: url });
}

function addLocalLink(refs: MediaRef[], path: string): void {
  const name = showName(path);
  // No extension reads as a folder, which the folder sheet lists instead.
  if (/\.\w+$/.test(name)) refs.push({ kind: "l", name, ref: path });
}
