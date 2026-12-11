import { createHash } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

import { decodeHref, fileTarget } from "../shared/markdown-file-target.ts";
import { attachmentPictureName, markdownPictureTargets } from "../shared/markdown-pictures.ts";
import { isShownMessage } from "../src/lib/shown-message.ts";
import { extensionForMime, IMAGE_MAX_BYTES, resolveLocalFile, sniffImageMime } from "./attachments.ts";
import { writeFileAtomic } from "./atomic.ts";
import type { Message } from "./store.ts";

const NETWORK_PATH = /^[\\/]{2}/;

function inside(root: string, path: string): string | null {
  const rel = relative(root, path);
  return rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel : null;
}

function canonicalRoot(path: string): string[] {
  if (NETWORK_PATH.test(path)) return [];
  try {
    const real = realpathSync.native(path);
    return NETWORK_PATH.test(real) ? [] : [real];
  } catch {
    return [];
  }
}

/** Read the opened file within the limit even if its size changes after the path check. */
function readPictureBytes(path: string): Buffer | undefined {
  const fd = openSync(path, "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > IMAGE_MAX_BYTES) return;
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) break;
      offset += count;
    }
    if (offset === stat.size) return bytes.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

/** Capture the revision while the bot hands it over. A failed target leaves the reply intact. */
export function captureReplyPictures(
  message: Omit<Message, "id" | "at">,
  { baseDir, roots, attachmentsDir }: { baseDir?: string | null; roots: readonly string[]; attachmentsDir: string },
): Record<string, string> | undefined {
  if (message.role !== "bot" || message.kind !== "text" || !message.text?.includes("[") || !isShownMessage(message)) return;
  const pictures = new Map<string, string>();
  let workspaceRoots: string[] | undefined;
  let cacheRoot: string | undefined;
  for (const { href } of markdownPictureTargets(message.text)) {
    if (pictures.has(href)) continue;
    const attachment = attachmentPictureName(href);
    if (attachment) {
      pictures.set(href, attachment);
      continue;
    }
    if (/^file:\/\/[^/]/i.test(href) || NETWORK_PATH.test(decodeHref(href))) continue;
    const target = fileTarget(href, baseDir, true);
    const path = target === "web" ? null : target.path;
    if (!path || !isAbsolute(path) || NETWORK_PATH.test(path)) continue;
    try {
      workspaceRoots ??= roots.flatMap(canonicalRoot);
      cacheRoot ??= canonicalRoot(attachmentsDir)[0];
      if (![...roots, ...workspaceRoots, attachmentsDir, ...(cacheRoot ? [cacheRoot] : [])].some((root) => inside(root, path))) continue;
      const { path: source, size } = resolveLocalFile(path, cacheRoot ? [...workspaceRoots, cacheRoot] : workspaceRoots);
      const cached = cacheRoot && inside(cacheRoot, source);
      if ((cached && cached.includes(sep)) || size === 0 || size > IMAGE_MAX_BYTES) continue;
      const bytes = readPictureBytes(source);
      const ext = bytes && extensionForMime(sniffImageMime(bytes) ?? undefined);
      if (!bytes || !ext) continue;
      const name = `${createHash("sha256").update(bytes).digest("hex").slice(0, 40)}${ext}`;
      mkdirSync(attachmentsDir, { recursive: true, mode: 0o700 });
      writeFileAtomic(join(attachmentsDir, name), bytes, { mode: 0o600 });
      pictures.set(href, name);
    } catch {
      // The workspace file may disappear, or the local cache may be unwritable.
    }
  }
  return pictures.size ? Object.fromEntries(pictures) : undefined;
}
