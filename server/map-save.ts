import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { closeSync, fsync, ftruncateSync, openSync, readFileSync, writeSync, type Stats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import nodePath, { resolve } from "node:path";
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
  return inside !== "" && !inside.startsWith("..") && !paths.isAbsolute(inside) && !inside.split(/[\\/]/).some(part => part.toLowerCase() === ".git");
}

/** The worker's own file with every link resolved; throws for one its folder does not hold. */
export async function ownedFile(folder: string, path: string): Promise<{ real: string; info: Stats }> {
  const root = await realpath(folder);
  const real = await realpath(resolve(root, path));
  const info = await stat(real);
  if (!insideFolder(root, real) || !info.isFile()) throw new Error("not served");
  return { real, info };
}

/** Null for what the tab cannot edit: too big, binary or not UTF-8. */
export function textRevision(bytes: Buffer): string | null {
  return bytes.length <= TEXT_MAX && !bytes.includes(0) && isUtf8(bytes) ? createHash("sha256").update(bytes).digest("hex") : null;
}

function overwrite(fd: number, bytes: Buffer) {
  for (let at = 0; at < bytes.length;) at += writeSync(fd, bytes, at, bytes.length - at, at);
  ftruncateSync(fd, bytes.length);
}

/** Writes only over `baseRevision`; null once the file reads as saved, else the bytes it holds. In place: Windows refuses a rename over a file anything has open, and a rename drops its links and access list. */
async function saveOver(real: string, bytes: Buffer, baseRevision: string): Promise<Buffer | null> {
  const fd = openSync(real, "r+");
  try {
    const before = readFileSync(fd);
    if (textRevision(before) !== baseRevision) return before;
    try {
      overwrite(fd, bytes);
    } catch (error) {
      overwrite(fd, before);
      throw error;
    }
    await flush(fd);
  } finally {
    closeSync(fd);
  }
  const after = readFileSync(real);
  return after.equals(bytes) ? null : after;
}

export async function saveMapFile(req: IncomingMessage, res: ServerResponse, folder: string, path: string) {
  const parsed = saveSchema.safeParse(await readBody(req, BODY_MAX));
  if (!parsed.success || parsed.data.text.includes("\0")) return json(res, 400, { error: "text must be a string and baseRevision the version it was edited from" });
  const { text, baseRevision } = parsed.data;
  const bytes = Buffer.from(text);
  if (bytes.length > TEXT_MAX) return json(res, 413, { error: `A file saved here is capped at ${TEXT_MAX / 1_000_000} MB` });
  const file = await ownedFile(folder, path).catch(() => null);
  if (!file) return json(res, 404, { error: "No such file" });
  if (file.info.size > TEXT_MAX) return json(res, 415, { error: "Not a text file" });
  let there: Buffer | null;
  try {
    there = await saveOver(file.real, bytes, baseRevision);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT") return json(res, 404, { error: "No such file" });
    if (code === "EACCES" || code === "EPERM" || code === "EBUSY") return json(res, 403, { error: "Could not write this file" });
    throw error;
  }
  if (!there) return json(res, 200, { ok: true, revision: textRevision(bytes) });
  const revision = textRevision(there);
  return revision ? json(res, 409, { error: "conflict", text: there.toString(), revision }) : json(res, 415, { error: "Not a text file" });
}
