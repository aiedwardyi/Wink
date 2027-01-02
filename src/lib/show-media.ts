import type { Message } from "@/state/store";
import { isRoomImage, linkedFileSrc, mediaKey, messageRefs, sharedFileUrl, showKind, type MediaRef } from "./chat-media";
import type { FileTap } from "./open-file";
import { hostRoomBase, joinedRoomBase, joinedRoomIdOf, type RoomFile } from "./team-rooms";

export interface MediaSource {
  threadId: string;
  messages: readonly Message[];
  hasMore?: boolean;
  /** a hosted room lists its files from the room */
  roomId?: string;
  /** a hosted group with bots: its chat lists its files, the room's among them */
  hostedRoomId?: string;
  /** a group joined on another PC */
  joined?: true;
  filesMark?: string;
}

export interface MediaFile {
  key: string;
  name: string;
  /** epoch ms of the message or upload that brought it */
  at: number;
  src?: string;
  preview?: string;
  /** A joined file's small picture, or null for a clip that would download in full. */
  thumb?: string | null;
  image?: boolean;
  retryPicture?: true;
  /** sits with the pictures, opened like a file */
  video?: boolean;
  /** what a tap hands the open rule */
  tap?: FileTap;
  /** a local path the desktop opens */
  path?: string;
  size?: number;
  /** who sent it, in a room */
  sender?: string;
}

const VIDEO = /\.(mp4|m4v|mov|webm|mkv|avi)$/i;

export function mediaFile(threadId: string, ref: MediaRef, at: number): MediaFile {
  const key = mediaKey(threadId, ref);
  const { kind, name, size } = ref;
  if (kind === "u") return { key, name, at, src: key, image: true };
  if (ref.original) return { key, name, at, src: linkedFileSrc(threadId, ref.original), preview: key, image: true, retryPicture: true };
  if (kind === "a" || kind === "s") return { key, name, at, src: key, image: true, retryPicture: true };
  // a room file opens as the room's own Media list opens it
  if (kind === "r") return { key, name, at, ...roomFile(threadId, key, { name, type: ref.type ?? "", bytes: size }) };
  const video = VIDEO.test(ref.ref) || undefined;
  // An attached file streams from its PC like a linked one, so a phone opens it too.
  const src = kind === "f" ? linkedFileSrc(threadId, ref.ref) : key;
  const tap = { threadId, path: ref.ref };
  return showKind(ref.ref) === "image" ? { key, name, at, src, path: ref.ref, image: true, tap } : { key, name, at, src, path: ref.ref, size, video, tap };
}

const seen = new WeakMap<Message, { roomId?: string; files: MediaFile[] }>();

/** What one message brought, in the order the chat shows it. */
export function messageMedia(threadId: string, message: Message, roomId?: string): MediaFile[] {
  let held = seen.get(message);
  if (!held || held.roomId !== roomId) seen.set(message, held = { roomId, files: messageRefs(message, roomId).map((ref) => mediaFile(threadId, ref, message.at)) });
  return held.files;
}

/** Every image and file in a chat's messages, newest first, each once; `roomId` adds a hosted group's room files. */
export function chatMedia(threadId: string, messages: readonly Message[], roomId?: string): MediaFile[] {
  const keys = new Set<string>();
  const files: MediaFile[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    for (const file of messageMedia(threadId, messages[i]!, roomId)) {
      if (keys.has(file.key)) continue;
      keys.add(file.key);
      files.push(file);
    }
  }
  return files;
}

/** A room file that is no picture: a clip by the type the room sniffed, opened from the room. */
function roomFile(threadId: string, src: string, file: { name: string; type: string; bytes?: number }): Pick<MediaFile, "src" | "size" | "video" | "tap"> {
  return { src, size: file.bytes, video: file.type.startsWith("video/") || undefined, tap: { threadId, path: file.name, src, type: file.type } };
}

export function roomMedia(threadId: string, roomId: string, files: ReadonlyArray<RoomFile & { at: number; sender?: string }>): MediaFile[] {
  const joined = joinedRoomIdOf(threadId);
  const base = joined ? joinedRoomBase(roomId) : hostRoomBase(roomId);
  return files.map((file) => {
    const src = sharedFileUrl(base, file);
    const item = { key: file.id, name: file.name, at: file.at };
    if (isRoomImage(file)) return { ...item, src, image: true, thumb: joined ? `${base}/files/${file.id}/thumb` : undefined };
    return { ...item, sender: file.sender, ...roomFile(threadId, src, file), thumb: joined ? null : undefined };
  });
}
