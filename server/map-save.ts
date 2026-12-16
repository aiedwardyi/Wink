import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { open, realpath, stat, unlink, writeFile, type FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import nodePath, { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { json, readBody } from "./http-helpers.ts";

/** The most a file tab shows as text, so what it shows it can also save. */
export const TEXT_MAX = 1_000_000;
// JSON writes a control character as six bytes.
const BODY_MAX = TEXT_MAX * 6 + 1_000;

const saveSchema = z.object({ text: z.string(), baseRevision: z.string().min(1) });
const saving = new Map<string, Promise<void>>();

// Only the active file polls. Keep its validator without accumulating filenames or bytes.
let lastText: { stamp: string; etag: string } | undefined;
function stamp(real: string, info: BigIntStats) {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${real}`;
}

export function unchanged(real: string, info: BigIntStats, etag: string | undefined) {
  return etag && lastText?.etag === etag && lastText.stamp === stamp(real, info);
}

/** A write under a .git, even a nested one, could plant a hook. */
export function insideFolder(root: string, real: string, paths: Pick<typeof nodePath, "relative" | "isAbsolute"> = nodePath): boolean {
  const inside = paths.relative(root, real);
  return inside !== "" && !paths.isAbsolute(inside) && !inside.split(/[\\/]/).some(part => part === ".." || part.toLowerCase() === ".git");
}

export async function ownedFile(folder: string, path: string, write = false) {
  const root = await realpath(folder);
  const target = resolve(root, path);
  const real = await realpath(target);
  const missing = () => Object.assign(new Error("No such file"), { code: "ENOENT" });
  if (!insideFolder(root, real)) throw missing();
  const before = await stat(real, { bigint: true });
  if (!before.isFile()) throw missing();
  const file = await open(real, (write ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    const current = async () => {
      if (await realpath(target) !== real) return false;
      const now = await stat(real, { bigint: true });
      return now.dev === info.dev && now.ino === info.ino;
    };
    if (before.dev !== info.dev || before.ino !== info.ino || !await current()) throw missing();
    return { real, file, info, current };
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function readTextBytes(file: FileHandle) {
  const bytes = Buffer.allocUnsafe(TEXT_MAX + 1);
  let at = 0;
  while (at < bytes.length) {
    const { bytesRead: n } = await file.read(bytes, at, bytes.length - at, at);
    if (!n) break;
    at += n;
  }
  return bytes.subarray(0, at);
}

/** Null for what the tab cannot edit: too big, binary or not UTF-8. */
export function textRevision(real: string, bytes: Buffer, info?: BigIntStats): string | null {
  if (bytes.length > TEXT_MAX || bytes.includes(0) || !isUtf8(bytes)) return null;
  const revision = createHash("sha256").update(real).update("\0").update(bytes).digest("hex");
  if (info) lastText = { stamp: stamp(real, info), etag: `"${revision}"` };
  return revision;
}

async function overwrite(file: FileHandle, bytes: Buffer) {
  for (let at = 0; at < bytes.length;) {
    const { bytesWritten: n } = await file.write(bytes, at, bytes.length - at, at);
    if (!n) throw new Error("Incomplete write");
    at += n;
  }
  await file.truncate(bytes.length);
}

async function replacement(folder: string, path: string) {
  const { real, file } = await ownedFile(folder, path);
  try { return { real, conflict: await readTextBytes(file) }; }
  finally { await file.close(); }
}

async function saveOver(folder: string, path: string, bytes: Buffer, baseRevision: string) {
  const { real, file, info, current } = await ownedFile(folder, path, true);
  const key = `${info.dev}:${info.ino}`;
  const previous = saving.get(key);
  let done!: () => void;
  const promise = new Promise<void>(resolve => { done = resolve; });
  saving.set(key, promise);
  try {
    await previous;
    const before = await readTextBytes(file);
    if (textRevision(real, before) !== baseRevision) return { real, conflict: before };
    // In-place writes keep open handles and permissions. An outside writer cannot be locked across the final check.
    const backup = join(dirname(real), `.edit-${randomUUID()}.bak`);
    await writeFile(backup, before, { flag: "wx", mode: 0o600, flush: true });
    let keep = false;
    try {
      if (!await current()) return replacement(folder, path);
      const latest = await readTextBytes(file);
      if (!latest.equals(before)) return { real, conflict: latest };
      try {
        await overwrite(file, bytes);
      } catch (error) {
        try { await overwrite(file, before); }
        catch (restore) {
          keep = true;
          throw new AggregateError([error, restore], `Could not save or restore the file. Original kept at ${backup}`);
        }
        throw error;
      }
      keep = true;
      await file.sync();
      keep = false;
      if (!await current()) return replacement(folder, path);
      const saved = await file.stat({ bigint: true });
      const after = await readTextBytes(file);
      return { real, conflict: after.equals(bytes) ? null : after, saved };
    } finally {
      if (!keep) await unlink(backup);
    }
  } finally {
    done();
    if (saving.get(key) === promise) saving.delete(key);
    await file.close();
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
  const revision = textRevision(real, conflict ?? bytes, "saved" in result ? result.saved : undefined);
  if (!conflict) return json(res, 200, { ok: true, revision });
  return revision ? json(res, 409, { error: "conflict", text: conflict.toString(), revision }) : json(res, 415, { error: "Not a text file" });
}
