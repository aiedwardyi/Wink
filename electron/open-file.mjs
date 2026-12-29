import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { fileMenuTemplate } from "./context-menu.mjs";

// Unlisted types are revealed in their folder, never launched.
const OPENABLE_EXTENSIONS = new Set([
  "docx", "doc", "xlsx", "xls", "pptx", "ppt", "pdf", "txt", "md", "csv", "json", "rtf", "odt", "ods", "odp", "html", "htm",
  "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "mp3", "wav", "m4a", "mp4", "mov", "webm",
]);

const isInside = (root, target) => target === root || target.startsWith(root + path.sep);

// Explorer opens a folder named "x.{CLSID}" as that shell view (Control Panel and the like).
const SHELL_VIEW_NAME = /\.\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/i;

// macOS starts or installs these folders; any other bundle holds Contents/Info.plist.
const MAC_PROGRAM_NAME = /\.(?:app|action|workflow|scptd|wdgt|prefpane|saver|m?pkg)$/i;

const isProgramFolder = async (folder, fsp, platform) => {
  if (platform === "win32") return SHELL_VIEW_NAME.test(path.basename(folder));
  if (platform !== "darwin") return false;
  return MAC_PROGRAM_NAME.test(folder) || fsp.stat(path.join(folder, "Contents", "Info.plist")).then(() => true, () => false);
};

// Paths come from model-rendered markdown, so they are untrusted. The policy
// reads the real path, so a .pdf symlink to an .exe is revealed, not run. A
// UNC path would authenticate to a remote host before anything is checked, and
// a colon past the drive names an alternate data stream.
export async function resolveOpenTarget(rawPath, { base, fsp = fs.promises, platform = process.platform } = {}) {
  if (typeof rawPath !== "string" || !path.isAbsolute(rawPath)) throw new Error("That file path is invalid");
  const withoutLine = rawPath.replace(/([./\\][^:/\\]+):\d+(?::\d+)?$/, "$1");
  if (platform === "win32") rawPath = withoutLine;
  if (platform === "win32" && (/^[\\/]{2}/.test(rawPath) || rawPath.slice(2).includes(":"))) throw new Error("That file path is invalid");
  let filePath;
  try {
    filePath = await fsp.realpath(rawPath);
  } catch (error) {
    if (error.code === "ENOENT" && rawPath !== withoutLine) return resolveOpenTarget(withoutLine, { base, fsp, platform });
    throw new Error("That file no longer exists");
  }
  if (base) {
    const root = await fsp.realpath(base).catch(() => null);
    if (!root || !isInside(root, filePath)) throw new Error("That file is outside the bot's folder");
  }
  const stat = await fsp.stat(filePath);
  if (stat.isDirectory()) return { filePath, directory: true, action: await isProgramFolder(filePath, fsp, platform) ? "reveal" : "folder" };
  if (!stat.isFile()) throw new Error("That path is not a file");
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return { filePath, directory: false, action: OPENABLE_EXTENSIONS.has(ext) ? "open" : "reveal" };
}

const isPage = (filePath) => /^\.html?$/i.test(path.extname(filePath));

// A page with the kit styles inlined opens from a temp copy; the bot's own file is never written.
// The copy sits elsewhere, so a base keeps its relative files pointing at the page's own folder.
function withBase(copy, filePath) {
  const text = Buffer.from(copy).toString("latin1");
  const at = text.indexOf("<style data-wink-kit>");
  if (at < 0 || /<base\b/i.test(text)) return copy;
  const base = `<base href="${pathToFileURL(path.dirname(filePath) + path.sep).href.replaceAll("&", "&amp;")}">`;
  return Buffer.concat([copy.subarray(0, at), Buffer.from(base), copy.subarray(at)]);
}

async function openedCopy(filePath, copy, tmp, fsp) {
  const folder = path.join(tmp, "wink-pages", crypto.createHash("sha1").update(filePath).digest("hex").slice(0, 12));
  await fsp.mkdir(folder, { recursive: true });
  const dest = path.join(folder, path.basename(filePath));
  await fsp.writeFile(dest, withBase(copy, filePath));
  return dest;
}

export async function openLocalFile(rawPath, { shell, copy, tmp = os.tmpdir(), ...options }) {
  const { filePath, action } = await resolveOpenTarget(rawPath, options);
  if (action === "reveal") {
    shell.showItemInFolder(filePath);
    return action;
  }
  const target = action === "open" && copy instanceof Uint8Array && isPage(filePath) ? await openedCopy(filePath, copy, tmp, options.fsp ?? fs.promises) : filePath;
  // openPath resolves an error string rather than rejecting
  if (await shell.openPath(target)) throw new Error(action === "folder" ? "That folder could not be opened" : "That file could not be opened");
  return action;
}

export async function showLocalFile(rawPath, { shell, ...options }) {
  const { filePath } = await resolveOpenTarget(rawPath, options);
  shell.showItemInFolder(filePath);
}

// The save dialog confirms before overwriting. Picking the file itself copies
// nothing; realpath catches it under another case or a short 8.3 name too.
async function saveFileCopy(filePath, { dialog, downloads, window, copy, fsp = fs.promises }) {
  const { canceled, filePath: dest } = await dialog.showSaveDialog(window, { defaultPath: path.join(downloads, path.basename(filePath)) });
  if (canceled || !dest || (await fsp.realpath(dest).catch(() => null)) === filePath) return false;
  // A kit page's copy is the page with its kit styles inlined, which the server made; the file itself has none.
  if (copy instanceof Uint8Array && isPage(filePath)) await fsp.writeFile(dest, copy);
  else await fsp.copyFile(filePath, dest);
  return true;
}

export async function saveLocalFile(rawPath, { dialog, downloads, window, copy, ...options }) {
  const { filePath, directory } = await resolveOpenTarget(rawPath, options);
  if (directory) throw new Error("That path is not a file");
  return saveFileCopy(filePath, { dialog, downloads, window, copy, fsp: options.fsp });
}

// File name the Save dialog offers for an image menu target. A data: URL
// takes its extension from the media type; a linked file takes its path's
// name; a name-less path falls back to image.png.
export function imageSaveName(srcURL) {
  try {
    if (typeof srcURL !== "string") return "image.png";
    if (srcURL.startsWith("data:")) {
      const media = srcURL.slice(5, srcURL.indexOf(",")).split(";")[0].trim().toLowerCase();
      if (media === "image/jpeg") return "image.jpg";
      if (media === "image/gif") return "image.gif";
      if (media === "image/webp") return "image.webp";
      return "image.png";
    }
    const url = new URL(srcURL);
    // a linked file's route ends in "linked-file"; its real name is in the query
    const isLinked = /^\/api\/threads\/[\w-]+\/linked-file$/.test(url.pathname);
    const name = isLinked ? (url.searchParams.get("path") ?? "").split(/[\\/]/).pop() : path.basename(url.pathname);
    return name || "image.png";
  } catch {
    return "image.png";
  }
}

// Same bytes the viewer's Download button fetches: the attachment route for
// app images, the remote bytes for markdown ones, decoded for data: URLs.
export async function imageBytes(srcURL, fetchImpl = fetch) {
  if (typeof srcURL === "string" && srcURL.startsWith("data:")) {
    const comma = srcURL.indexOf(",");
    const binary = srcURL.slice(5, comma).includes(";base64");
    const body = srcURL.slice(comma + 1);
    return new Uint8Array(binary ? Buffer.from(body, "base64") : Buffer.from(decodeURIComponent(body), "utf8"));
  }
  const response = await fetchImpl(srcURL);
  if (!response.ok) throw new Error(`That image could not be downloaded (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

// Fetch for image saves. The local server 401s /api/* without the bearer,
// so same-origin saves carry it; the web never sees the token.
export function imageFetchFor(srcURL, { origin, token, fetchImpl = fetch } = {}) {
  return (url, init) => {
    if (origin && token && typeof srcURL === "string" && !srcURL.startsWith("data:")) {
      try {
        if (new URL(srcURL).origin === origin) {
          return fetchImpl(url, { ...init, redirect: "error", headers: { ...init?.headers, Authorization: `Bearer ${token}` } });
        }
      } catch {
        // unparsable source: plain fetch below
      }
    }
    return fetchImpl(url, init);
  };
}

// The save dialog confirms before overwriting. Cancel writes nothing; a
// fetch failure rejects for the caller's error box.
export async function saveImageCopy(srcURL, { dialog, downloads, window, name, fetchImpl = fetch, fsp = fs.promises }) {
  const { canceled, filePath } = await dialog.showSaveDialog(window, {
    defaultPath: path.join(downloads, typeof name === "string" && name && name !== "." && name !== ".." ? path.basename(name) : imageSaveName(srcURL)),
  });
  if (canceled || !filePath) return false;
  await fsp.writeFile(filePath, await imageBytes(srcURL, fetchImpl));
  return true;
}

// Resolves first, so a rejected path never gets a menu.
export async function fileMenuFor(rawPath, { text, shell, clipboard, dialog, downloads, window, onSaveError, ...options }) {
  const { filePath, directory } = await resolveOpenTarget(rawPath, options);
  return fileMenuTemplate({ directory }, text, {
    show: () => shell.showItemInFolder(filePath),
    save: () => saveFileCopy(filePath, { dialog, downloads, window, fsp: options.fsp }).catch(onSaveError),
    copyPath: () => clipboard.writeText(filePath),
  });
}
