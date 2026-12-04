// What is attached to the next message: text too long for the input or a
// file dropped onto the window. Chips fold back into a normal prompt on
// send, so every driver receives the same message shape.
import { z } from "zod";

import { holdReload } from "./reload-hold.ts";
import { keepTrayMedia } from "./tray-media.ts";

export type PasteAttachment = {
  kind: "paste";
  id: string;
  text: string;
  size: number;
  lines: number;
  /** Where in the typed text it was pasted; unset means after the text. */
  at?: number;
};

export type FileAttachment = {
  kind: "file";
  id: string;
  path: string;
  name: string;
  size: number;
  type?: string;
  /** Set when the file was uploaded; it counts toward the per-message upload limit. */
  uploadId?: string;
  /** A picture too big to go inline: the saved smaller copy the bot sees. */
  preview?: string;
  /** A hosted room's upload of this desktop file, what teammates get when its path is outside the project. */
  copy?: string;
};

/** A file still on its way to the PC. Send waits until it becomes a file chip. */
export type UploadAttachment = {
  kind: "upload";
  id: string;
  uploadId?: string;
  name: string;
  size: number;
  type: string;
  lastModified: number;
  sent: number;
  state: "uploading" | "resuming" | "failed" | "repick";
  /** A big picture whose upload also saves a smaller copy. */
  shrink?: boolean;
  /** A picture sent whole to the image route; the chip it becomes. */
  picture?: "image" | "file";
  /** A document sent whole to the route that keeps its name. */
  document?: true;
};

export type ImageAttachment = {
  kind: "image";
  id: string;
  path: string;
  name: string;
  size: number;
  mime: string;
};

export type Attachment = PasteAttachment | FileAttachment | ImageAttachment | UploadAttachment;

export type ImageSupport = "supported" | "unsupported" | "unknown";

export type ComposerThreadNotice = { threadId: string; text: string };

/** Image-refusal copy for the composer that produced it. */
export function imageSupportNotice(
  support: ImageSupport,
  copy: { unsupported: string; loading: string },
): string | null {
  if (support === "supported") return null;
  return support === "unknown" ? copy.loading : copy.unsupported;
}

/** A composer notice follows its thread, never the app shell. */
export function visibleComposerNotice(
  notice: ComposerThreadNotice | null,
  threadId: string,
): string | null {
  if (!notice || notice.threadId !== threadId) return null;
  return notice.text;
}

export function imageSupportForTargets(
  instances: readonly { instanceId: string; capabilities?: { images?: boolean } }[],
  targets: readonly { modelSelection: { instanceId: string } }[],
): ImageSupport {
  // no bot answers, so no engine reads the picture
  if (!targets.length) return "supported";
  let unknown = false;
  for (const target of targets) {
    const instance = instances.find((candidate) => candidate.instanceId === target.modelSelection.instanceId);
    if (!instance) {
      unknown = true;
      continue;
    }
    if (instance.capabilities?.images !== true) return "unsupported";
  }
  return unknown ? "unknown" : "supported";
}

export function isAttachment(value: unknown): value is Attachment {
  if (!value || typeof value !== "object") return false;
  const attachment = value as Record<string, unknown>;
  if (typeof attachment.id !== "string" || !validSize(attachment.size)) return false;
  if (attachment.kind === "paste") {
    return (
      typeof attachment.text === "string" &&
      typeof attachment.lines === "number" &&
      Number.isInteger(attachment.lines) &&
      attachment.lines >= 1 &&
      (attachment.at === undefined || (typeof attachment.at === "number" && Number.isInteger(attachment.at) && attachment.at >= 0))
    );
  }
  if (attachment.kind === "file") {
    return (
      typeof attachment.path === "string" &&
      attachment.path.length > 0 &&
      typeof attachment.name === "string"
    );
  }
  if (attachment.kind === "image") {
    return (
      typeof attachment.path === "string" &&
      attachment.path.length > 0 &&
      typeof attachment.name === "string" &&
      typeof attachment.mime === "string" &&
      attachment.mime.startsWith("image/")
    );
  }
  if (attachment.kind === "upload") return StoredUpload.safeParse(attachment).success;
  return false;
}

/** A File cannot be read again after a reload, so a stored upload waits for a re-pick. */
export function restoredAttachment(attachment: Attachment): Attachment {
  return attachment.kind === "upload" ? { ...attachment, state: "repick" } : attachment;
}

const StoredUpload = z.object({
  uploadId: z.string().optional(),
  name: z.string(),
  type: z.string(),
  lastModified: z.number(),
  sent: z.number().nonnegative(),
});

function validSize(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Past this, a paste stops reading as typing and becomes an attachment.
 * Long-but-narrow (a stack trace, a log) counts by line, not just chars. */
export const PASTE_CHARS = 900;
export const PASTE_LINES = 12;

/** Matches readBody's default, the send routes' JSON body limit. */
export const SEND_BODY_MAX_BYTES = 1_000_000;

/** Room for the send's other fields beside the message text. */
export function fitsOneSend(text: string): boolean {
  return byteLength(JSON.stringify(text)) + 4096 <= SEND_BODY_MAX_BYTES;
}

export function isLongPaste(text: string): boolean {
  return text.length >= PASTE_CHARS || countLines(text) >= PASTE_LINES;
}

// A shorter paste stays in the box and the bot reads it as typed; Auto Notes learns it was pasted from the send's marks.
const draftPastes = new Map<string, string[]>();
const sendPastes = new Map<string, Array<[number, number]>>();

export function notePaste(draftId: string, text: string): void {
  draftPastes.set(draftId, [...(draftPastes.get(draftId) ?? []), text]);
}

/** [from, to) of every place a paste still sits word for word in the sent text; one edited after pasting reads as typed.
 * Line ends are compared alike: a Windows clipboard hands the paste over with \r\n, the box holds \n. */
export function pasteSpans(sent: string, pastes: readonly string[]): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const paste of new Set(pastes.map((text) => text.replace(/\r\n?/g, "\n").trim()).filter(Boolean))) {
    const at = new RegExp(paste.split("\n").map((line) => line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("(?:\\r\\n?|\\n)"), "g");
    for (const hit of sent.matchAll(at)) spans.push([hit.index, hit.index + hit[0].length]);
  }
  return spans.sort((a, b) => a[0] - b[0]);
}

/** Moves a draft's pastes onto its send; a retry with the same sendId carries them again. */
export function markPastes(draftId: string, sendId: string, sent: string): void {
  const spans = pasteSpans(sent, draftPastes.get(draftId) ?? []);
  draftPastes.delete(draftId);
  if (!spans.length) return;
  sendPastes.set(sendId, spans);
  for (const oldest of sendPastes.keys()) {
    if (sendPastes.size <= 50) break;
    sendPastes.delete(oldest);
  }
}

export function pasteMarks(sendId: string): Array<[number, number]> | undefined {
  return sendPastes.get(sendId);
}

export function countLines(text: string): number {
  return text.split("\n").length;
}

function newId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `a${Math.random().toString(36).slice(2)}`;
}

export function fileAttachment(name: string, path: string, size: number, type = ""): FileAttachment {
  const attachment: FileAttachment = { kind: "file", id: newId(), path, name, size };
  if (type) attachment.type = type;
  return attachment;
}

export function uploadAttachment(file: Pick<File, "name" | "size" | "type" | "lastModified">, shrink = false): UploadAttachment {
  const chip: UploadAttachment = {
    kind: "upload",
    id: newId(),
    name: file.name,
    size: file.size,
    type: file.type,
    lastModified: file.lastModified,
    sent: 0,
    state: "uploading",
  };
  if (shrink) chip.shrink = true;
  return chip;
}

/** Matches the server's IMAGE_MAX_BYTES — checked client-side so an
 * oversized paste is refused before the upload starts, not mid-stream. */
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const DOCUMENT_MAX_BYTES = 25 * 1024 * 1024;
/** Matches claude.ts NATIVE_IMAGE_MAX_BYTES, the lowest inline limit; other engines open the path. */
export const IMAGE_INLINE_MAX_BYTES = 5 * 1024 * 1024;

const DOCUMENT_EXTENSION = /\.(pdf|docx?|xlsx?|pptx?|txt|md|csv|json)$/i;

export function isImageFile(file: { type: string; size: number }): boolean {
  return (
    file.type.startsWith("image/") &&
    ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(file.type.split(";")[0]!.trim().toLowerCase())
  );
}

/** GIF keeps its frames as a plain file. */
export function shrinksImage(file: { type: string; size: number }): boolean {
  return file.size > IMAGE_INLINE_MAX_BYTES && ["image/png", "image/jpeg", "image/webp"].includes(file.type.split(";")[0]!.trim().toLowerCase());
}

/** The saved smaller copy of a big picture, or undefined when none fits. */
export async function shrunkImagePath(
  file: Blob & { name: string },
  shrink: (file: Blob, maxBytes: number) => Promise<Blob | null>,
  uploader: (file: File) => Promise<{ path: string }> = uploadAttachmentFile,
): Promise<string | undefined> {
  try {
    const small = await shrink(file, IMAGE_INLINE_MAX_BYTES);
    return small ? (await uploader(new File([small], file.name, { type: small.type }))).path : undefined;
  } catch {
    return undefined;
  }
}

/** The upload route's copy of a desktop file, or undefined when it takes no such file. */
export async function roomCopyPath(
  file: Pick<File, "name" | "size" | "type" | "arrayBuffer">,
  uploader: (file: Pick<File, "name" | "type" | "arrayBuffer">, document: boolean) => Promise<{ path: string }> = uploadAttachmentFile,
): Promise<string | undefined> {
  const picture = isImageFile(file) && file.size <= IMAGE_MAX_BYTES;
  if (!picture && !(DOCUMENT_EXTENSION.test(file.name) && file.size <= DOCUMENT_MAX_BYTES)) return undefined;
  try {
    return (await uploader(file, !picture)).path;
  } catch {
    return undefined;
  }
}

export async function uploadAttachmentFile(
  file: Pick<File, "name" | "type" | "arrayBuffer">,
  document = false,
  signal?: AbortSignal,
): Promise<{ path: string; name?: string; mime: string; bytes: number }> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const headers = new Headers({ "content-type": file.type || "application/octet-stream" });
  if (document) headers.set("x-attachment-name", encodeURIComponent(file.name));
  const response = await holdReload(
    fetch("/api/attachments", {
      method: "POST",
      headers,
      body: bytes,
      signal,
    }),
  );
  if (!response.ok) {
    const detail = (await response.json().catch(() => ({ error: response.statusText }))) as { error?: string };
    throw Object.assign(new Error(detail.error ?? "upload failed"), { status: response.status });
  }
  return z.object({ path: z.string(), name: z.string().optional(), mime: z.string(), bytes: z.number() }).parse(await response.json());
}

/** Persist a pasted image server-side and return the attachment chip data.
 * When the engine accepts images in the prompt, returns an ImageAttachment.
 * When the engine does not support inline images, returns a FileAttachment
 * so the bot can open the file from disk via its tools. */
export async function pasteImageAttachment(
  file: File,
  allowImages = true,
  uploader: (file: File) => Promise<{ path: string; mime: string; bytes: number }> = uploadAttachmentFile,
): Promise<Attachment | null> {
  if (!isImageFile(file)) return null;
  const saved = await uploader(file);
  const name = file.name || "pasted image";
  if (allowImages) {
    return { kind: "image", id: newId(), path: saved.path, name, size: saved.bytes, mime: saved.mime };
  }
  return { kind: "file", id: newId(), path: saved.path, name, size: saved.bytes };
}

/** Drops 0-byte images. Chromium on Windows pastes a screenshot as an empty
 * image.png while another app holds the clipboard; the desktop app rereads it. */
export async function rereadEmptyImages(
  files: readonly File[],
  readClipboardImage?: () => Promise<Uint8Array<ArrayBuffer> | null>,
): Promise<File[]> {
  const kept = files.filter((file) => file.size > 0);
  if (kept.length === files.length || !readClipboardImage) return kept;
  const png = await readClipboardImage().catch(() => null);
  return png?.length ? [...kept, new File([png], "image.png", { type: "image/png" })] : kept;
}

/** Legacy wrapper for image-only intake. */
export async function imageAttachmentFromFile(file: File): Promise<ImageAttachment | null> {
  const result = await pasteImageAttachment(file, true);
  return result?.kind === "image" ? result : null;
}

export function pasteAttachment(text: string): PasteAttachment {
  const id = newId();
  // measured once, here: a chip re-renders on every keystroke in the
  // composer, and encoding half a megabyte each time would be felt
  return { kind: "paste", id, text, size: byteLength(text), lines: countLines(text) };
}

/** Move a pasted attachment into the editable composer draft without
 * running the text back through the paste threshold. */
export function appendPastedText(text: string, pasted: string): string {
  if (!text) return pasted;
  return `${text}${text.endsWith("\n") ? "" : "\n\n"}${pasted}`;
}

/** Keeps each anchored paste beside the typed text around it when the box text changes. */
export function movePasteAnchors(attachments: Attachment[], before: string, after: string): Attachment[] {
  if (before === after) return attachments;
  const limit = Math.min(before.length, after.length);
  let start = 0;
  while (start < limit && before[start] === after[start]) start++;
  let end = 0;
  while (end < limit - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  let moved = false;
  const next = attachments.map((a) => {
    if (a.kind !== "paste" || a.at === undefined || a.at <= start) return a;
    const at = a.at >= before.length - end ? a.at + after.length - before.length : after.length - end;
    if (at === a.at) return a;
    moved = true;
    return { ...a, at };
  });
  return moved ? next : attachments;
}

export const INLINE_DROP_LIMIT = 512 * 1024;

export type DroppedFile = Pick<File, "name" | "size" | "type" | "text">;

/** Turn a browser drop into composer attachments. Electron-backed files
 * keep their disk path; small pathless text drops keep their contents.
 * Promise.all preserves the user's drop order even when text reads finish
 * in a different order. */
export async function attachmentsFromDroppedFiles<T extends DroppedFile>(
  files: readonly T[],
  getPath: (file: T) => string,
): Promise<{ attachments: Attachment[]; rejectedNames: string[] }> {
  const results = await Promise.all(
    files.map(async (file) => {
      const path = safeGetPath(file, getPath);
      if (path) return { attachment: fileAttachment(file.name, path, file.size) };
      if (isInlineText(file) && file.size <= INLINE_DROP_LIMIT) {
        try {
          return { attachment: pasteAttachment(await file.text()) };
        } catch {
          // Treat an unreadable browser drag like any other pathless file.
        }
      }
      return { rejectedName: file.name };
    }),
  );

  return {
    attachments: results.flatMap((result) =>
      "attachment" in result && result.attachment ? [result.attachment] : [],
    ),
    rejectedNames: results.flatMap((result) =>
      "rejectedName" in result && result.rejectedName ? [result.rejectedName] : [],
    ),
  };
}

function isInlineText(file: DroppedFile): boolean {
  return file.type.startsWith("text/") || file.type === "application/json";
}

/** A browser or older desktop shell has no disk path to expose. */
function safeGetPath<T>(file: T, getPath: (file: T) => string): string {
  try {
    return getPath(file);
  } catch {
    return "";
  }
}

/** What the paste actually weighs — String#length counts UTF-16 units, so
 * it reads a third under on accented text and half under on CJK. */
export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** The prompt the bot receives: what was typed, then one block per
 * attachment. Tagged blocks rather than fences — pasted code and markdown
 * carry fences of their own, and nesting them loses the boundary. A file
 * needs only its path: every driver here is an agent that can open it. */
export function composeMessage(text: string, attachments: Attachment[]): string {
  const parts = [""];
  const anchored: { at: number; index: number; block: string }[] = [];
  attachments.forEach((a, i) => {
    if (a.kind === "paste") {
      const encoded = /<(?:\/?pasted-text|attached-image|attached-file)/i.test(a.text);
      const pasted = encoded ? a.text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") : a.text;
      const block = `<pasted-text index="${i + 1}"${encoded ? ' encoding="xml"' : ""}>\n${pasted}\n</pasted-text>`;
      if (a.at !== undefined && a.at < text.length) anchored.push({ at: a.at, index: i, block });
      else parts.push(block);
    } else if (a.kind === "image") {
      parts.push(`<attached-image path="${escapeAttribute(a.path)}" />`);
    } else if (a.kind === "file") {
      const type = a.type ? ` type="${escapeAttribute(a.type)}"` : "";
      const preview = a.preview ? ` preview="${escapeAttribute(a.preview)}"` : "";
      const copy = a.copy ? ` copy="${escapeAttribute(a.copy)}"` : "";
      if (a.preview) parts.push(`<attached-image path="${escapeAttribute(a.preview)}" />`);
      parts.push(`<attached-file path="${escapeAttribute(a.path)}" name="${escapeAttribute(a.name)}" size="${a.size}"${type}${preview}${copy} />`);
    }
  });
  // cut the typed text at every offset first: trimming around one block must not move another's offset
  anchored.sort((x, y) => x.at - y.at || x.index - y.index);
  let from = 0;
  const body = anchored.flatMap(({ at, block }) => {
    const piece = text.slice(from, at);
    from = at;
    return [piece, block];
  });
  // a block ends the line before it, but the indent of the line after is the user's own
  parts[0] = [...body, text.slice(from)].map((piece) => piece.replace(/^\s*\n|\s+$/g, "")).filter(Boolean).join("\n\n").trim();
  return parts.filter(Boolean).join("\n\n");
}

/** File paths are untrusted prompt content. Keep them inside the quoted
 * attribute even when a filename contains XML characters or line breaks. */
export function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\t", "&#9;")
    .replaceAll("\r", "&#13;")
    .replaceAll("\n", "&#10;");
}

function unescapeAttribute(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&#9;", "\t")
    .replaceAll("&#13;", "\r")
    .replaceAll("&#10;", "\n")
    .replaceAll("&amp;", "&");
}

export type AttachedFile = { path: string; name: string; size?: number; preview?: string };

const ATTACHED_FILE = /<attached-file\s+path="([^"]*)"((?:\s+[a-z]+="[^"]*")*)\s*\/?>/g;
const PASTED_TEXT = /<pasted-text(?:\s+index="\d+")?(\s+encoding="xml")?>\n?([\s\S]*?)\n?<\/pasted-text>/g;

function attachedFile(rawPath: string, rawAttributes: string): AttachedFile {
  const path = unescapeAttribute(rawPath);
  const attributes = Object.fromEntries(
    [...rawAttributes.matchAll(/([a-z]+)="([^"]*)"/g)].map(([, key, value]) => [key, unescapeAttribute(value ?? "")]),
  );
  const file: AttachedFile = { path, name: attributes.name || attachmentBasename(path) };
  const size = Number(attributes.size);
  if (attributes.size && Number.isFinite(size) && size >= 0) file.size = size;
  if (attributes.preview) file.preview = attributes.preview;
  return file;
}

/** One-line previews: each attached file reads as its name, in place. */
export function attachedFilePreview(text: string, label = (name: string) => name): string {
  return splitAttachments(text, label).display;
}

/** Split a stored user message into its display text and the images and
 * files it attached, for transcript rendering. Tags never show in the bubble. */
export function splitAttachedImages(text: string): { display: string; images: string[]; files: AttachedFile[]; tags: string[] } {
  return splitAttachments(text);
}

function splitAttachments(text: string, label?: (name: string) => string): { display: string; images: string[]; files: AttachedFile[]; tags: string[] } {
  const pasted: string[] = [];
  let display = text.replace(
    PASTED_TEXT,
    (_match, encoded: string | undefined, inner: string) => {
      pasted.push(encoded ? unescapeAttribute(inner) : inner);
      return `\0PASTE${pasted.length - 1}\0`;
    },
  );
  const images: string[] = [];
  const tags: string[] = [];
  display = display.replace(/<attached-image\s+path="([^"]*)"\s*\/?>(?:\s*\n)?/g, (match, raw: string) => {
    tags.push(match.trim());
    const path = unescapeAttribute(raw);
    if (path) images.push(path);
    return "";
  });
  const files: AttachedFile[] = [];
  const filePattern = label ? ATTACHED_FILE : new RegExp(`${ATTACHED_FILE.source}(?:\\s*\\n)?`, "g");
  display = display.replace(filePattern, (match, path: string, rest: string) => {
    tags.push(match.trim());
    const file = attachedFile(path, rest);
    files.push(file);
    if (label) return label(file.name);
    return "";
  });
  display = display.replace(/\0PASTE(\d+)\0/g, (_match, index: string) => pasted[Number(index)] ?? "");
  // a big picture's original shows as its smaller copy
  const shown = files.filter((file) => !file.preview || !images.includes(file.preview));
  return { display: display.trim(), images, files: shown, tags };
}

const onOwnLines = (text: string, at: number, length: number) =>
  (at === 0 || text[at - 1] === "\n") && (at + length === text.length || text[at + length] === "\n");

/** A sent message's pictures and files as chips Edit can remove, each with the tags it sends; a big picture's smaller copy goes with its file. */
export function sentAttachments(text: string): { attachment: FileAttachment | ImageAttachment; tags: string[] }[] {
  const chips: { attachment: FileAttachment | ImageAttachment; tags: string[] }[] = [];
  splitAttachedImages(text).tags.forEach((tag, index) => {
    const id = `sent-${index}`;
    const image = /^<attached-image\s+path="([^"]*)"/.exec(tag);
    if (image) {
      const path = unescapeAttribute(image[1]!);
      chips.push({ attachment: { kind: "image", id, path, name: attachmentBasename(path), size: 0, mime: "" }, tags: [tag] });
      return;
    }
    const match = new RegExp(ATTACHED_FILE.source).exec(tag);
    if (!match) return;
    const file = attachedFile(match[1]!, match[2] ?? "");
    const attachment = fileAttachment(file.name, file.path, file.size ?? 0);
    attachment.id = id;
    const copy = chips.findIndex((chip) => chip.attachment.kind === "image" && chip.attachment.path === file.preview);
    const tags = copy < 0 ? [tag] : [...chips.splice(copy, 1)[0]!.tags, tag];
    chips.push({ attachment, tags });
  });
  return chips;
}

export function editedMessageText(initial: string, draft: string, tags?: readonly string[]): string {
  const attached = splitAttachedImages(initial);
  const kept = tags ?? attached.tags;
  if (draft.trim() === attached.display && kept.length === attached.tags.length) return initial.trim();
  const pasted = [...initial.matchAll(PASTED_TEXT)];
  let text = draft;
  let end = text.length;
  for (let index = pasted.length - 1; index >= 0; index--) {
    const [block, encoded, raw] = pasted[index];
    const inner = encoded ? unescapeAttribute(raw) : raw;
    if (!inner || inner.length > end) continue;
    let at = text.lastIndexOf(inner, end - inner.length);
    while (at >= 0 && !onOwnLines(text, at, inner.length)) at = at > 0 ? text.lastIndexOf(inner, at - 1) : -1;
    if (at < 0) continue;
    text = text.slice(0, at) + block + text.slice(at + inner.length);
    end = at;
  }
  return [text.trim(), ...kept].filter(Boolean).join("\n\n");
}

/** The bare filename a saved attachment path ends in — what the serving
 * route expects. Works for POSIX and Windows separators. */
export function attachmentBasename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? "";
}

/** The renderer never loads a transcript-provided URL directly. Only names
 * the attachment server itself can have generated become same-origin image
 * URLs; malformed and executable-image paths render nothing, while a string
 * that looks remote can at most resolve to a local generated filename. */
export function attachmentImageUrl(path: string): string | null {
  const name = attachmentBasename(path);
  if (!/^[A-Za-z0-9-]+\.(png|jpg|gif|webp)$/.test(name)) return null;
  return `/api/attachments/${encodeURIComponent(name)}`;
}

/** Shared intake for the attach button and file drops on every device.
 * A file with no disk path that the attachment route won't take becomes an
 * upload chip; the caller starts its upload from `uploads`. */
export async function intakeFiles<T extends DroppedFile & Pick<File, "arrayBuffer"> & Partial<Pick<File, "lastModified">>>(
  _files: readonly T[],
  _opts: {
    allowImages: boolean;
    getPath: (file: T) => string;
    /** Saves a big picture's smaller copy; the browser passes shrunkPicture. */
    shrunkPath?: (file: T) => Promise<string | undefined>;
    /** Saves a hosted room's copy of a desktop file; Composer passes roomCopyPath. */
    roomCopy?: (file: T) => Promise<string | undefined>;
    t:(key: "composer.uploadFailed", vars?: Record<string, string | number>) => string;
  },
): Promise<{ attachments: Attachment[]; uploads: { id: string; file: T }[]; notice: string | null }> {
  const files = [..._files];
  const { allowImages, getPath } = _opts;
  const shrunkPath = _opts.shrunkPath ?? (async () => undefined);
  const roomCopy = _opts.roomCopy ?? (async () => undefined);
  const onDisk = async (file: T, path: string) => {
    const attachment = fileAttachment(file.name, path, file.size, file.type);
    const copy = await roomCopy(file);
    if (copy) attachment.copy = copy;
    return attachment;
  };
  const attachments: Attachment[] = [];
  const uploads: { id: string; file: T }[] = [];
  const bigUpload = (file: T, shrink = false) => {
    const chip = uploadAttachment({ name: file.name, size: file.size, type: file.type, lastModified: file.lastModified ?? 0 }, shrink);
    attachments.push(chip);
    uploads.push({ id: chip.id, file });
  };
  // Finish each selected file in sequence so the chips retain the order in
  // which the user chose or dropped them.
  const take = async (file: T) => {
    const path = safeGetPath(file, getPath);
    if (isImageFile(file)) {
      // the original stays a file the bot can open; its smaller copy goes inline
      const shrink = allowImages && shrinksImage(file);
      if (path && (!allowImages || shrink || file.size > IMAGE_MAX_BYTES)) {
        const attachment = await onDisk(file, path);
        const preview = shrink ? await shrunkPath(file) : undefined;
        if (preview) attachment.preview = preview;
        attachments.push(attachment);
      } else if (shrink || file.size > IMAGE_MAX_BYTES) {
        bigUpload(file, shrink);
      } else {
        // A pathless image (phone, web) has no other way to reach the bot, so
        // it uploads even when the engine cannot read it inline, same as paste.
        // Its chip shows at once, so Send waits for it.
        const chip = uploadAttachment({ name: file.name || "pasted image", size: file.size, type: file.type, lastModified: file.lastModified ?? 0 });
        chip.picture = allowImages ? "image" : "file";
        attachments.push(chip);
        uploads.push({ id: chip.id, file });
      }
      return;
    }
    if (path) {
      attachments.push(await onDisk(file, path));
    } else if (DOCUMENT_EXTENSION.test(file.name) && file.size <= DOCUMENT_MAX_BYTES) {
      // Its chip shows at once, so Send waits for it.
      const chip = uploadAttachment({ name: file.name, size: file.size, type: file.type, lastModified: file.lastModified ?? 0 });
      chip.document = true;
      attachments.push(chip);
      uploads.push({ id: chip.id, file });
    } else if (file.type === "text/plain") {
      const result = await attachmentsFromDroppedFiles([file], getPath);
      attachments.push(...result.attachments);
      if (result.rejectedNames.length) bigUpload(file);
    } else {
      bigUpload(file);
    }
  };
  for (const file of files) {
    const start = attachments.length;
    await take(file);
    if (file instanceof Blob) for (const attachment of attachments.slice(start)) keepTrayMedia(attachment.id, file);
  }
  return { attachments, uploads, notice: null };
}
