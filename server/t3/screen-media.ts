import { basename, extname } from "node:path";
import { escapeAttribute, unescapeAttribute } from "../../shared/attachment-attr.ts";
import { LOCAL_TAG } from "../../shared/room-routing.ts";
import { extensionForMime, saveDocument, saveImage } from "../attachments.ts";

type Meta = { name: string; mimeType: string; sizeBytes: number };
const types = new Map([["png", "image/png"], ["jpg", "image/jpeg"], ["gif", "image/gif"], ["webp", "image/webp"]]);

/** Keeps Wink's own copy, which syncs to other PCs, and returns the tag a saved message carries for it. */
export function saveUpload({ name, mimeType }: Meta, bytes: Buffer) {
  if (extensionForMime(mimeType)) return `<attached-image path="${escapeAttribute(saveImage(bytes, mimeType).path)}" />`;
  const saved = saveDocument(bytes, name);
  return `<attached-file path="${escapeAttribute(saved.path)}" name="${escapeAttribute(saved.name)}" size="${saved.bytes}" />`;
}

export const pictureName = (id: string) => /^wink-([A-Za-z0-9-]+)-(png|jpg|gif|webp)$/.exec(id)?.slice(1).join(".");

/** A saved message as the chat screen shows it: pictures as pictures, other files by name, never the raw tag. */
export function savedMessage(text: string) {
  const attachments: ({ type: "image"; id: string } & Meta)[] = [];
  const shown = text.replace(LOCAL_TAG, (_tag, kind: string, path: string, rest: string) => {
    const file = basename(unescapeAttribute(path).replaceAll("\\", "/"));
    const ext = extname(file).slice(1).toLowerCase();
    const mimeType = types.get(ext);
    if (kind === "image" && mimeType) {
      attachments.push({ type: "image", id: "wink-" + file.slice(0, -ext.length - 1) + "-" + ext, name: file, mimeType, sizeBytes: 1 });
      return "";
    }
    return unescapeAttribute(/\sname="([^"]*)"/.exec(rest)?.[1] ?? "") || file;
  });
  return attachments.length || shown !== text ? { text: shown.trim(), attachments } : { text, attachments };
}
