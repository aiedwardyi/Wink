import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsync, ftruncateSync, openSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import nodePath, { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { json, readBody } from "./http-helpers.ts";

/** The most a file tab shows as text, so what it shows it can also save. */
export const TEXT_MAX = 1_000_000;
// JSON writes a control character as six bytes.
const BODY_MAX = TEXT_MAX * 6 + 1_000;

const saveSchema = z.object({ text: z.string(), baseRevision: z.string().min(1) });
const flush = promisify(fsync);

/** A write under a .git, even a nested one, could plant a hook. */
export function insideFolder(root: string, real: string, paths: Pick<typeof nodePath, "relative" | "isAbsolute"> = nodePath): boolean {
  const inside = paths.relative(root, real);
  return inside !== "" && !paths.isAbsolute(inside) && !inside.split(/[\\/]/).some(part => part === ".." || part.toLowerCase() === ".git");
}

export function ownedFile(folder: string, path: string, write = false) {
  const root = realpathSync.native(folder);
  const target = resolve(root, path);
  const real = realpathSync.native(target);
  const missing = () => Object.assign(new Error("No such file"), { code: "ENOENT" });
  if (!insideFolder(root, real)) throw missing();
  const before = statSync(real, { bigint: true });
  if (!before.isFile()) throw missing();
  const fd = openSync(real, (write ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd, { bigint: true });
    const current = () => {
      if (realpathSync.native(target) !== real) return false;
      const now = statSync(real, { bigint: true });
      return now.dev === info.dev && now.ino === info.ino;
    };
    if (before.dev !== info.dev || before.ino !== info.ino || !current()) throw missing();
    return { real, fd, size: Number(info.size), current };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function readTextBytes(fd: number) {
  const bytes = Buffer.allocUnsafe(TEXT_MAX + 1);
  let at = 0;
  while (at < bytes.length) {
    const n = readSync(fd, bytes, at, bytes.length - at, at);
    if (!n) break;
    at += n;
  }
  return bytes.subarray(0, at);
}

/** Null for what the tab cannot edit: too big, binary or not UTF-8. */
export function textRevision(real: string, bytes: Buffer): string | null {
  return bytes.length <= TEXT_MAX && !bytes.includes(0) && isUtf8(bytes)
    ? createHash("sha256").update(real).update("\0").update(bytes).digest("hex") : null;
}

function overwrite(fd: number, bytes: Buffer) {
  for (let at = 0; at < bytes.length;) {
    const n = writeSync(fd, bytes, at, bytes.length - at, at);
    if (!n) throw new Error("Incomplete write");
    at += n;
  }
  ftruncateSync(fd, bytes.length);
}

function replacement(folder: string, path: string) {
  const { real, fd } = ownedFile(folder, path);
  try { return { real, conflict: readTextBytes(fd) }; }
  finally { closeSync(fd); }
}

async function saveOver(folder: string, path: string, bytes: Buffer, baseRevision: string) {
  const { real, fd, current } = ownedFile(folder, path, true);
  try {
    const before = readTextBytes(fd);
    if (textRevision(real, before) !== baseRevision) return { real, conflict: before };
    // In-place writes keep open handles and permissions. An outside writer cannot be locked across the final check.
    const backup = join(dirname(real), `.edit-${randomUUID()}.bak`);
    writeFileSync(backup, before, { flag: "wx", mode: 0o600, flush: true });
    let keep = false;
    try {
      if (!current()) return replacement(folder, path);
      const latest = readTextBytes(fd);
      if (!latest.equals(before)) return { real, conflict: latest };
      try {
        overwrite(fd, bytes);
      } catch (error) {
        try { overwrite(fd, before); }
        catch (restore) {
          keep = true;
          throw new AggregateError([error, restore], `Could not save or restore the file. Original kept at ${backup}`);
        }
        throw error;
      }
      keep = true;
      await flush(fd);
      keep = false;
      if (!current()) return replacement(folder, path);
      const after = readTextBytes(fd);
      return { real, conflict: after.equals(bytes) ? null : after };
    } finally {
      if (!keep) unlinkSync(backup);
    }
  } finally {
    closeSync(fd);
  }
}

export async function saveMapFile(req: IncomingMessage, res: ServerResponse, folder: string, path: string) {
  const parsed = saveSchema.safeParse(await readBody(req, BODY_MAX));
  if (!parsed.success || parsed.data.text.includes("\0")) return json(res, 400, { error: "text must be a string and baseRevision the version it was edited from" });
  const { text, baseRevision } = parsed.data;
  const bytes = Buffer.from(text);
  if (bytes.length > TEXT_MAX) return json(res, 413, { error: `A file saved here is capped at ${TEXT_MAX / 1_000_000} MB` });
  let result;
  try {
    result = await saveOver(folder, path, bytes, baseRevision);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return json(res, 404, { error: "No such file" });
    if (code === "EACCES" || code === "EPERM" || code === "EBUSY") return json(res, 403, { error: "Could not write this file" });
    throw error;
  }
  const { real, conflict } = result;
  const revision = textRevision(real, conflict ?? bytes);
  if (!conflict) return json(res, 200, { ok: true, revision });
  return revision ? json(res, 409, { error: "conflict", text: conflict.toString(), revision }) : json(res, 415, { error: "Not a text file" });
}
