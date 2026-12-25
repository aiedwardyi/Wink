import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative } from "node:path";
import { resolveDataDir } from "./data-dir.ts";

const MAX_PICTURE_BYTES = 3 * 1024 * 1024;
const BUILT_PICTURE = /^\/assets\/([\w.-]+)-[\w-]{8}(\.(?:webp|jpg|png))$/;

function pictureFolder(): string | null {
  try {
    const folder = join(realpathSync(resolveDataDir("server/scene-pictures.ts")), "scene-pictures");
    return statSync(folder).isDirectory() ? folder : null;
  } catch {
    return null;
  }
}

/** False for a file still being written: a WebP says its own size, a JPEG and a PNG have an end mark. */
function whole(data: Buffer, type: string): boolean {
  if (type === ".webp") return data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP" && data.readUInt32LE(4) + 8 <= data.length;
  if (type === ".jpg") return data.readUInt16BE(0) === 0xffd8 && data.readUInt16BE(data.length - 2) === 0xffd9;
  return data.toString("latin1", 1, 4) === "PNG" && data.toString("latin1", data.length - 8, data.length - 4) === "IEND";
}

function ownPicture(name: string, type: string): Buffer | null {
  const folder = pictureFolder();
  if (!folder) return null;
  try {
    // realpath first, so a link can't lead the file out of the folder.
    const file = realpathSync(join(folder, name + type));
    const inside = relative(folder, file);
    if (inside.startsWith("..") || isAbsolute(inside) || extname(file).toLowerCase() !== type) return null;
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_PICTURE_BYTES) return null;
    const data = readFileSync(file);
    return whole(data, type) ? data : null;
  } catch {
    return null;
  }
}

/** This PC's own version of a built picture, from `<dataDir>/scene-pictures`, else for Night Rain the built `file`. Null: send the built one as ever. */
export function scenePicture(pathname: string, file: string): { data: Buffer; etag: string } | null {
  const [, name, type] = BUILT_PICTURE.exec(pathname) ?? [];
  if (!name || !type) return null;
  const data = ownPicture(name, type) ?? (name.startsWith("night-rain") ? readFileSync(file) : null);
  return data && { data, etag: `"${createHash("sha1").update(data).digest("base64url")}"` };
}
