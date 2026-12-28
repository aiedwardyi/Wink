// The teammate's own copies of a joined room's files, fetched through the door
// with the guest key and checked against the entry's sha256 before they count.
import { createHash, randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";

import { DATA_DIR } from "../config.ts";
import { sendJson, serveSharedPage } from "../linked-files.ts";
import { saveFile, sendBlob, writeAll } from "./files.ts";
import type { GuestClient, GuestResult } from "./guest-client.ts";
import { joinedKey, joinedUpload, joinedUploadBytes, saveJoinedUpload, type JoinedFile } from "./joined.ts";

const roomDir = (roomId: string) => join(DATA_DIR, "joined-files", roomId);
export const waitingDir = (roomId: string) => join(roomDir(roomId), "waiting");

async function holdUpload(roomId: string, req: IncomingMessage, query: URLSearchParams): Promise<GuestResult<JoinedFile> & { uploadId?: string }> {
  const key = joinedKey(roomId)?.key;
  if (!key) return { ok: false, status: 409, error: "this room is read-only" };
  const uploadId = query.get("uploadId") ?? "";
  try {
    const value = await saveFile(req, Number(req.headers["content-length"] ?? 0), roomId, {
      owner: "me", name: query.get("name"), uploadId, still: () => joinedKey(roomId)?.key === key, any: true,
    }, { dir: waitingDir(roomId), used: joinedUploadBytes(roomId), keep: (file) => saveJoinedUpload(roomId, uploadId, file) });
    return { ok: true, value, uploadId };
  } catch (error) {
    return { ok: false, status: (error as { status?: number }).status ?? 500, error: (error as Error).message };
  }
}

export async function removeJoinedFiles(roomId: string): Promise<void> {
  if (!/^[\w-]{1,64}$/.test(roomId)) throw new Error("bad room id");
  await rm(roomDir(roomId), { recursive: true, force: true });
}

export async function dropJoinedFiles(roomId: string, ids: readonly string[]): Promise<void> {
  await Promise.all(ids.map((id) => rm(join(roomDir(roomId), id), { force: true })));
}

/** The held copy, when it is all there. */
export function cachedJoinedFile(roomId: string, file: JoinedFile): string | null {
  const path = join(roomDir(roomId), file.id);
  try {
    return statSync(path).size === file.bytes ? path : null;
  } catch {
    return null;
  }
}

/** Streams a download into the cache; false unless every byte matched, cut past `file.bytes`. */
export async function keepJoinedFile(roomId: string, file: JoinedFile, body: IncomingMessage): Promise<boolean> {
  const dir = roomDir(roomId);
  const temp = join(dir, `.${randomBytes(9).toString("base64url")}.tmp`);
  const hash = createHash("sha256");
  let size = 0;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const handle = await open(temp, "wx", 0o600);
    try {
      for await (const chunk of body as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > file.bytes) break;
        hash.update(chunk);
        await writeAll(handle, chunk);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (size !== file.bytes || hash.digest("hex") !== file.sha256) throw new Error("mismatch");
    await rename(temp, join(dir, file.id));
    return true;
  } catch {
    body.destroy();
    await rm(temp, { force: true }).catch(() => {});
    return false;
  }
}

const ROUTE = /^\/api\/joined\/rooms\/([\w-]{1,64})\/(?:files(?:\/([A-Za-z0-9_-]{24})(\/preview|\/thumb|\/page(?:\/[^/]+(?:\/.*)?)?)?)?|(picture))$/;

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** Local only, like the rest of /api/joined/. False when the path isn't a file route. */
export async function joinedFileRoute(
  req: IncomingMessage, res: ServerResponse, method: string, url: URL, client: Pick<GuestClient, "start" | "upload" | "file" | "picture" | "media" | "thumb">, holder?: string,
): Promise<boolean> {
  const route = ROUTE.exec(url.pathname);
  if (!route) return false;
  const [, roomId, fileId, preview] = route as unknown as [string, string, string | undefined, string | undefined];
  if (method === "DELETE" && fileId) {
    reply(res, 403, { error: "forbidden" });
    return true;
  }
  const picture = Boolean(route[4]);
  if (method === "GET" && !fileId && !picture) {
    client.start();
    const files = client.media(roomId);
    if (files) reply(res, 200, { files });
    else reply(res, 403, { error: "forbidden" });
    return true;
  }
  if (method !== (fileId || picture ? "GET" : "POST")) {
    reply(res, 404, { error: "not found" });
    return true;
  }
  client.start();
  if (!fileId && !picture) {
    const result = url.searchParams.has("sendId") ? await holdUpload(roomId, req, url.searchParams)
      : await client.upload(roomId, req, url.searchParams.get("name") ?? "", url.searchParams.get("uploadId") ?? "", req.headers["content-length"]);
    const extra = result.uploadId ? { uploadId: result.uploadId } : {};
    reply(res, result.ok ? 200 : result.status, result.ok ? { file: result.value, ...extra } : { error: result.error, ...extra });
    return true;
  }
  if (preview === "/thumb" && fileId) {
    const png = await client.thumb(roomId, fileId);
    res.writeHead(png ? 200 : 204, { "content-type": "image/png", "x-content-type-options": "nosniff", "cache-control": "no-store" });
    res.end(png);
    return true;
  }
  const local = fileId && joinedUpload(roomId, fileId)?.file;
  const held: GuestResult<{ file: JoinedFile; path: string }> = local ? { ok: true, value: { file: local, path: join(waitingDir(roomId), local.id) } }
    : picture ? await client.picture(roomId) : await client.file(roomId, fileId!);
  const page = preview?.startsWith("/page");
  if (!held.ok) (page ? sendJson : reply)(res, held.status, { error: held.error });
  else if (page) await serveSharedPage(req, res, roomId, held.value.file, held.value.path, holder).catch(() => sendJson(res, 404, { error: "not found" }));
  else if (!(await sendBlob(req, res, held.value.path, held.value.file, picture || preview !== undefined))) reply(res, 404, { error: "not found" });
  return true;
}
