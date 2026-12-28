// How a picked file becomes the chip its message carries, from the composer or from a message that waits for the link.
import type { UploadDone, UploadJob } from "./big-upload";
import { measurePicture, rememberFile } from "./chat-image";
import { attachmentBasename, attachmentImageUrl, fileAttachment, uploadAttachmentFile, type FileAttachment, type ImageAttachment, type UploadAttachment } from "./composer-attachments";

export function uploadedFile(id: string, result: UploadDone, uploadId?: string, picture?: UploadAttachment["picture"]): FileAttachment | ImageAttachment {
  if (picture === "image") return { kind: "image", id, path: result.path, name: result.name, size: result.size, mime: result.type };
  const file = fileAttachment(result.name, result.path, result.size, result.type);
  file.id = id;
  file.uploadId = uploadId;
  if (result.preview) file[picture ? "copy" : "preview"] = result.preview;
  return file;
}

export async function uploadPicture(file: File, signal?: AbortSignal, id?: string) {
  const [saved] = await Promise.all([uploadAttachmentFile(file, false, signal, id), measurePicture(file)]);
  rememberFile(attachmentImageUrl(saved.path), file);
  return saved;
}

export const sendPicture = (file: File, chip: UploadAttachment): UploadJob["send"] => chip.document ? async (signal) => {
  const saved = await uploadAttachmentFile(file, true, signal, chip.id);
  return { path: saved.path, name: saved.name ?? attachmentBasename(file.name), size: saved.bytes, type: file.type };
} : chip.localPath ? async (signal) => {
  const preview = chip.shrink ? undefined : (await uploadPicture(file, signal, chip.id)).path;
  return { path: chip.localPath!, name: file.name, size: file.size, type: file.type, preview };
} : chip.picture && !chip.shrink ? async (signal) => {
  const saved = await uploadPicture(file, signal, chip.id);
  return { path: saved.path, name: file.name || "pasted image", size: saved.bytes, type: saved.mime };
} : undefined;
