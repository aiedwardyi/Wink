import { createHash, randomUUID } from "node:crypto";
import { constants, copyFile, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

import { ATTACHMENTS_DIR, ensureAttachmentsDir, extensionForMime } from "../attachments.ts";
import type { Message } from "../store.ts";
import { roomFile } from "./files.ts";
import { holdRoomFiles, roomFilesRoot } from "./files-folder.ts";

const copies = new Map<string, Promise<void>>();

/** Bots that start at the same moment share one copy: two at once can fail on Windows, and the picture would be left out. */
function storeCopy(source: string, target: string, bytes: number): Promise<void> {
  const running = copies.get(target);
  if (running) return running;
  const copy = (async () => {
    const cached = await stat(target).catch(() => null);
    if (cached?.size === bytes) return;
    const temp = join(ATTACHMENTS_DIR, `${randomUUID()}.tmp`);
    try {
      await copyFile(source, temp, constants.COPYFILE_EXCL);
      if ((await stat(temp)).size === bytes) await rename(temp, target);
    } finally {
      await rm(temp, { force: true }).catch(() => {});
    }
  })().finally(() => copies.delete(target));
  copies.set(target, copy);
  return copy;
}

/** A room's file by its type's ending: engines attach a picture from the attachment store alone, and open a PDF by its ending. */
async function storedCopy(roomId: string, folder: string, id: string, ending: (type: string) => string | null): Promise<string | null> {
  const file = roomFile(roomId, id);
  const ext = file && ending(file.type);
  if (!file || !ext) return null;
  const source = await realpath(join(folder, file.id));
  if (dirname(source) !== folder || (await stat(source)).size !== file.bytes) return null;
  const key = createHash("sha256").update(`${roomId}\n${file.id}\n${file.sha256}`).digest("hex");
  const target = join(ATTACHMENTS_DIR, `room-${key}${ext}`);
  ensureAttachmentsDir();
  await storeCopy(source, target, file.bytes);
  return (await stat(target)).size === file.bytes ? target : null;
}

/** Where a bot of this PC opens a PDF of the room; null when it is gone. */
export async function roomPdf(roomId: string, id: string): Promise<string | null> {
  try {
    const release = holdRoomFiles();
    try {
      return await storedCopy(roomId, await realpath(join(roomFilesRoot(), roomId)), id, (type) => (type === "application/pdf" ? ".pdf" : null));
    } finally {
      release();
    }
  } catch {
    return null;
  }
}

export async function roomTurnMessages(roomId: string | undefined, messages: Message[]): Promise<Message[]> {
  if (!roomId || !messages.some((message) => message.kind === "text" && message.roomFiles?.some((file) => !file.deleted && file.type.startsWith("image/")))) return messages;
  let release: () => void;
  try {
    release = holdRoomFiles();
  } catch {
    return messages;
  }
  try {
    const folder = await realpath(join(roomFilesRoot(), roomId)).catch(() => null);
    if (!folder) return messages;
    const out: Message[] = [];
    for (const message of messages) {
      if (message.kind !== "text") {
        out.push(message);
        continue;
      }
      const tags: string[] = [];
      for (const attached of message.roomFiles ?? []) {
        if (attached.deleted) continue;
        try {
          const target = await storedCopy(roomId, folder, attached.id, extensionForMime);
          if (!target) continue;
          const path = target.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\r", "&#13;").replaceAll("\n", "&#10;");
          tags.push(`<attached-image path="${path}" />`);
        } catch {
          // A missing or deleted blob must not discard the rest of the conversation.
        }
      }
      out.push(tags.length ? { ...message, text: [message.text, ...tags].filter(Boolean).join("\n") } : message);
    }
    return out;
  } finally {
    release();
  }
}
