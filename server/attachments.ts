// Uploaded images and documents become files every CLI engine can open by path.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { basename, extname, isAbsolute, join, relative } from "node:path";
import { DATA_DIR } from "./config.ts";

export const ATTACHMENTS_DIR = join(DATA_DIR, "attachments");

/** The spec's ceiling: a screenshot bigger than this is rejected before it
 * is ever buffered, matching the composer's existing size discipline. */
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const DOCUMENT_MAX_BYTES = 25 * 1024 * 1024;

const DOCUMENT_EXTENSIONS = new Set([".pdf", ".docx", ".doc", ".xlsx", ".xls", ".pptx", ".ppt", ".txt", ".md", ".csv", ".json"]);

/** Mimes the endpoint accepts, mapped to the extension stored on disk.
 * Sniffing is not attempted — a lie here only changes the filename. */
const IMAGE_MIMES: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
};

export function extensionForMime(mime: string | undefined): string | null {
  if (!mime) return null;
  return IMAGE_MIMES[mime.split(";")[0]!.trim().toLowerCase()] ?? null;
}

export function ensureAttachmentsDir(): void {
  mkdirSync(ATTACHMENTS_DIR, { recursive: true, mode: 0o700 });
}

export interface SavedAttachment {
  path: string;
  name?: string;
  mime: string;
  bytes: number;
}

export async function receiveAttachment(req: IncomingMessage): Promise<SavedAttachment> {
  const mime = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() ?? "";
  const rawName = req.headers["x-attachment-name"];
  let name: string | undefined;
  let ext = "";
  if (rawName !== undefined) {
    if (Array.isArray(rawName)) throw Object.assign(new Error("invalid attachment name"), { status: 400 });
    try {
      // eslint-disable-next-line no-control-regex -- Uploaded names are display metadata only.
      name = decodeURIComponent(rawName).split(/[\\/]/).pop()!.replace(/[\x00-\x1f\x7f<>:"|?*]/g, "");
    } catch {
      throw Object.assign(new Error("invalid attachment name"), { status: 400 });
    }
    ext = extname(name);
    if (!DOCUMENT_EXTENSIONS.has(ext.toLowerCase())) {
      throw Object.assign(new Error("unsupported document type"), { status: 400, code: "unsupported_type" });
    }
  } else if (!extensionForMime(mime)) {
    throw Object.assign(new Error("content-type must be an image type or a supported document name must be provided"), { status: 400, code: "unsupported_type" });
  }
  const limit = name === undefined ? IMAGE_MAX_BYTES : DOCUMENT_MAX_BYTES;
  const kind = name === undefined ? "image" : "document";
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    let settled = false;
    const fail = (status: number, message: string) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      reject(Object.assign(new Error(message), { status }));
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      received += chunk.byteLength;
      if (received > limit) return fail(413, `${kind} exceeds ${limit} bytes`);
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      if (!received) return fail(400, `empty ${kind}`);
      settled = true;
      try {
        const bytes = Buffer.concat(chunks);
        const id = req.headers["x-attachment-id"];
        const path = saveBytes(bytes, ext || extensionForMime(mime)!, Array.isArray(id) ? undefined : id);
        resolve({ path, ...(name && { name }), mime: name ? "application/octet-stream" : mime, bytes: received });
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOSPC") Object.assign(error, { status: 507 });
        reject(error);
      }
    });
    req.on("error", (error) => fail(400, error.message));
    req.on("close", () => {
      if (!req.readableEnded) fail(400, "upload aborted");
    });
  });
}

function saveBytes(bytes: Buffer, ext: string, id?: string): string {
  ensureAttachmentsDir();
  // A lost reply can be followed by a restart. Only the same pick with the same bytes gets its file back.
  const key = id ? createHash("sha256").update(id).update("\0").update(bytes).digest("hex").slice(0, 36) : randomUUID();
  const path = join(ATTACHMENTS_DIR, key + ext);
  if (id && storedAttachment(path)) {
    if (readFileSync(path).equals(bytes)) return path;
    return saveBytes(bytes, ext);
  }
  writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });
  return path;
}

export function saveImage(bytes: Buffer, mime: string): SavedAttachment {
  const ext = extensionForMime(mime);
  if (!ext) throw Object.assign(new Error("unsupported image type"), { status: 400 });
  if (bytes.byteLength === 0) throw Object.assign(new Error("empty image"), { status: 400 });
  if (bytes.byteLength > IMAGE_MAX_BYTES) {
    throw Object.assign(new Error(`image exceeds ${IMAGE_MAX_BYTES} bytes`), { status: 413 });
  }
  const path = saveBytes(bytes, ext);
  return { path, mime: mime.split(";")[0]!.trim().toLowerCase(), bytes: bytes.byteLength };
}

/** Format from magic bytes, never from the name or a claimed mime. */
export function sniffImageMime(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  const head = bytes.subarray(0, 6).toString("latin1");
  if (head === "GIF87a" || head === "GIF89a") return "image/gif";
  if (bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

// Reject network paths before fs access, which can block on a share.
export function resolveLocalFile(path: string, roots: readonly string[], kind = "file", elsewhere: (real: string) => boolean = () => false): { path: string; size: number } {
  const fail = (status: number, msg: string) => Object.assign(new Error(msg), { status });
  const folders = roots.join(", ") || "none set";
  const outside = `${path}: ${kind} must be inside your project or workspace folder (${folders}); save it there first`;
  const missing = `${path}: file not found`;
  if (/^[\\/]{2}/.test(path)) throw fail(403, outside);
  if (!isAbsolute(path)) throw fail(400, `${path}: path must be absolute, inside ${folders}`);
  let real: string;
  try {
    real = realpathSync.native(path);
  } catch {
    throw fail(404, missing);
  }
  if (/^[\\/]{2}/.test(real)) throw fail(403, outside);
  if (!roots.some((root) => under(root, real) !== null) && !elsewhere(real)) throw fail(403, outside);
  let size: number;
  try {
    const stat = statSync(real);
    if (!stat.isFile()) throw fail(400, "not a regular file");
    size = stat.size;
  } catch (e) {
    if ((e as { status?: number }).status) throw e;
    throw fail(404, missing);
  }
  return { path: real, size };
}

/** `real` relative to `root`, or null when it is outside it. */
function under(root: string, real: string): string | null {
  if (/^[\\/]{2}/.test(root)) return null;
  try {
    const fromRoot = relative(realpathSync.native(root), real);
    return fromRoot.startsWith("..") || isAbsolute(fromRoot) ? null : fromRoot;
  } catch {
    return null;
  }
}

const isPublic = (path: string) => path.split(/[\\/]/).every((part) => !part.startsWith(".") && part.toLowerCase() !== "appdata");
const publicIn = (root: string, real: string) => {
  const fromRoot = under(root, real);
  return fromRoot !== null && isPublic(fromRoot);
};

/** A host file a room may copy: an upload, or a project file outside dot folders, AppData and Wink's data. */
export function sharableLocalFile(path: string, roots: readonly string[]): { path: string; size: number } {
  const file = resolveLocalFile(path, [ATTACHMENTS_DIR, ...roots]);
  if (under(ATTACHMENTS_DIR, file.path) !== null) return file;
  const allowed = under(DATA_DIR, file.path) === null && roots.some((root) => publicIn(root, file.path));
  if (!allowed) throw Object.assign(new Error(`${path}: private files can't be shared`), { status: 403 });
  return file;
}

/** A file the message box took, from anywhere sharableLocalFile does not call private. Awaited: it may lie on a slow network drive. */
export async function pickedLocalFile(path: string, roots: readonly string[], uploads = ATTACHMENTS_DIR): Promise<string> {
  const fail = (status: number, msg: string) => Object.assign(new Error(msg), { status });
  if (!isAbsolute(path) || /^[\\/]{2}[.?][\\/]/.test(path)) throw fail(400, `${path}: path must be absolute`);
  const real = await realpath(path).catch(() => { throw fail(404, `${path}: file not found`); });
  const allowed = [ATTACHMENTS_DIR, uploads].some((root) => publicIn(root, real)) ||
    (under(DATA_DIR, real) === null && (isPublic(real) || roots.some((root) => publicIn(root, real))));
  if (!allowed) throw fail(403, `${path}: private files can't be shared`);
  return real;
}

/** `anywhere` also takes one outside the roots, unless it lies in a dot folder, AppData or Wink's data. */
export function importLocalImage(path: string, roots: readonly string[], anywhere = false): SavedAttachment & { name: string } {
  const { path: real, size } = resolveLocalFile(path, roots, "image", (file) => anywhere && isPublic(file) && under(DATA_DIR, file) === null);
  const fail = (status: number, msg: string) => Object.assign(new Error(msg), { status });
  if (size === 0) throw fail(400, "empty image");
  if (size > IMAGE_MAX_BYTES) throw fail(413, `image exceeds ${IMAGE_MAX_BYTES} bytes`);
  const bytes = readFileSync(real);
  const mime = sniffImageMime(bytes);
  if (!mime) throw fail(400, "not a PNG, JPEG, GIF, or WebP image");
  const saved = saveImage(bytes, mime);
  return { ...saved, name: basename(saved.path) };
}

/** Historical uploads are direct children of the attachment store. Never follow a replaced link. */
export function storedAttachment(path: string): boolean {
  const name = basename(path);
  if (join(ATTACHMENTS_DIR, name) !== path || !/^[A-Za-z0-9-]+\.[A-Za-z0-9]+$/.test(name)) return false;
  if (!DOCUMENT_EXTENSIONS.has(extname(name).toLowerCase()) && !Object.values(IMAGE_MIMES).includes(extname(name))) return false;
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** Existence check with the same name discipline as readAttachment, without
 * reading up to 10MB of pixels just to learn the file is there. */
export function attachmentExists(name: string): boolean {
  if (!/^[A-Za-z0-9-]+\.(png|jpg|gif|webp)$/.test(name)) return false;
  try {
    return statSync(join(ATTACHMENTS_DIR, name)).isFile();
  } catch {
    return false;
  }
}

/** Read an attachment back for serving. Only names that are exactly a bare
 * filename (no separators, no dotfiles) inside ATTACHMENTS_DIR resolve —
 * the route must never become a general file server for the data dir. */
export function readAttachment(name: string): { bytes: Buffer; mime: string } | null {
  if (!/^[A-Za-z0-9-]+\.(png|jpg|jpeg|gif|webp)$/.test(name)) return null;
  const path = join(ATTACHMENTS_DIR, name);
  if (extname(path) === ".jpeg") return null; // saved as .jpg; .jpeg is not a name we write
  try {
    return { bytes: readFileSync(path), mime: mimeForExt(extname(path)) };
  } catch {
    return null;
  }
}

function mimeForExt(ext: string): string {
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    default:
      return "application/octet-stream";
  }
}
