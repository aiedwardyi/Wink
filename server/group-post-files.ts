import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

import { looksSensitive } from "./auto-approve.ts";
import { backupSettings } from "./config.ts";
import type { GroupPostContext, PostTarget, RoomFixDeps } from "./room-fixes.ts";
import { ownerRequest, roomById, type RoomFile } from "./rooms/db.ts";
import { discardUnpostedRoomFile, DOCUMENT_MAX_BYTES, MAX_MESSAGE_FILES, roomFileCheck, saveRoomStream } from "./rooms/files.ts";
import { roomFilesFolder } from "./rooms/files-folder.ts";
import type { GuestResult } from "./rooms/guest-client.ts";
import { writeRoomEntry } from "./rooms/mirror.ts";
import type { BotRecord } from "./store.ts";
import { workspaceDir } from "./workspace.ts";

export function fileRefusal(path: string, reason: string) {
  return { error: `Can't attach ${basename(path) || "file"}: ${reason}`.replace(/\s+/g, " ") };
}

function inside(root: string, path: string) {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
}

type Source = { handle: FileHandle; size: number; path: string; sha256: string };

// Names refused here only: the approval check reads whole commands, where process.env is ordinary code.
const SECRET_FILES = [
  /\.git-credentials|\.(codex|grok)[\\/]auth\.json|\bmuse[\\/]auth\.json|\.gemini[\\/]oauth_creds\.json|antigravity-oauth-token/i,
  /\.env(rc)?(?![a-z])(?![^\\/]*\.(md|[cm]?[jt]sx?|py|html?|pdf|png|jpe?g)$)[^\\/]*$/i,
  /[\\/](Login Data|Cookies)(["'\s]|$)/i,
];

function secretName(path: string) {
  return looksSensitive(path) || SECRET_FILES.some((rule) => rule.test(path));
}

const KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----|^PuTTY-User-Key-File-[^]*^Private-Lines:/m;

async function sourceFile(path: string, botId: string, dataDir: string): Promise<Source> {
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path)) throw new Error("use an absolute path on this PC.");
  if (process.platform === "win32" && path.includes(":", 2)) throw new Error("choose the file itself, not a stream inside it.");
  if (secretName(path)) throw new Error("the name looks like a secret.");
  const real = realpathSync.native(path);
  if (secretName(real)) throw new Error("the name looks like a secret.");
  const data = realpathSync.native(dataDir);
  const workspace = join(data, relative(dataDir, workspaceDir(botId)));
  const kept = [roomFilesFolder().path, backupSettings(dataDir).dir, join(homedir(), ".openmausbot-companion")];
  // Start fresh renames the data folder to <data>-backup-<stamp> beside it.
  const setAside = relative(dirname(data), real).startsWith(`${basename(data)}-backup-`);
  if ((inside(data, real) && !inside(workspace, real)) || setAside || kept.some((root) => existsSync(root) && inside(realpathSync.native(root), real))) {
    throw new Error("this is private Wink data.");
  }
  const info = lstatSync(real, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n) throw new Error("choose a regular file with no other links.");
  if (info.size > DOCUMENT_MAX_BYTES) throw new Error("files can be up to 1 GB.");
  if (!info.size) throw new Error("the file is empty.");
  const handle = await open(real, "r");
  try {
    const opened = await handle.stat({ bigint: true });
    if (opened.dev !== info.dev || opened.ino !== info.ino || opened.nlink !== 1n || realpathSync.native(real) !== real) throw new Error("the file changed.");
    const hash = createHash("sha256");
    const check = roomFileCheck();
    let tail = "";
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      hash.update(chunk);
      check.add(chunk);
      const text = tail + chunk.toString("latin1");
      if (KEY_BLOCK.test(text)) throw new Error("the file holds a private key.");
      tail = text.slice(-64);
    }
    const refused = check.refusal();
    if (refused) throw new Error(refused);
    return { handle, path, size: Number(info.size), sha256: hash.digest("hex") };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

function received<T>(result: GuestResult<T>): T {
  if (result.ok) return result.value;
  throw new Error(result.status === 503 ? "try again when the host is back online." : result.error);
}

export async function postGroupFiles(deps: RoomFixDeps, bot: BotRecord, target: PostTarget, text: string, paths: string[], context?: GroupPostContext) {
  let path = paths[0]!;
  if (context?.webhook) return fileRefusal(path, "a webhook started this turn.");
  if (paths.length > MAX_MESSAGE_FILES) return fileRefusal(paths[MAX_MESSAGE_FILES]!, `at most ${MAX_MESSAGE_FILES} files per message.`);
  const roomId = target.kind === "hosted" ? target.group.hosted?.roomId : target.room.roomId;
  if (!roomId) return fileRefusal(path, "this group has no shared room.");
  const client = target.kind === "joined" ? deps.fileClient?.() : undefined;
  if (target.kind === "joined" && !client) return fileRefusal(path, "try again when the host is back online.");
  const sources: Source[] = [];
  const files: RoomFile[] = [];
  let posted = false;
  try {
    for (path of paths) sources.push(await sourceFile(path, bot.id, deps.dataDir));
    for (const source of sources) {
      path = source.path;
      const name = basename(path);
      const uploadId = randomUUID();
      const info = await source.handle.stat();
      if (info.nlink !== 1 || info.size !== source.size) throw new Error("the file changed.");
      const stream = source.handle.createReadStream({ start: 0, autoClose: false, signal: context?.signal });
      const file = client
        ? received(await client.upload(roomId, stream, name, uploadId, String(source.size)))
        : await saveRoomStream(stream, source.size, roomId, { owner: "host", name, uploadId });
      files.push(file);
      if (file.sha256 !== source.sha256 || file.bytes !== source.size) throw new Error("the file changed.");
    }
    if (context?.signal?.aborted) throw new Error("the upload took too long.");
    if (target.kind === "joined") {
      const entry = received(await client!.botFiles(roomId, target.room.roomBotId, text, files.map(file => file.id), target.room.syncId, context?.unshared, context?.asOwner));
      if (entry.files?.length !== files.length || files.some((file, i) => entry.files?.[i]?.id !== file.id || entry.files[i]?.sha256 !== file.sha256)) {
        throw new Error("the host didn't confirm the files.");
      }
      posted = true;
      return { text: `Posted in "${target.room.name}".` };
    }
    const group = deps.store.group(target.group.id);
    if (group?.hosted?.roomId !== roomId || !group.memberIds.includes(bot.id) || !roomById(roomId)) throw new Error("the group changed.");
    const turnRootId = context?.threadId === group.threadId ? context.turnRootId : undefined;
    const { message } = writeRoomEntry(deps.store, { ...group, hosted: group.hosted }, { author: { kind: "bot", id: bot.id, name: bot.name }, text, files, turnRootId, unshared: context?.unshared, requestIds: context?.asOwner ? ownerRequest(roomId) : undefined }, undefined, context?.threadId === group.threadId ? undefined : { posted: true });
    posted = true;
    deps.store.patchGroup(group.id, { unread: true });
    context?.onPosted?.(group, text, message.id);
    return { text: `Posted in "${group.name}".` };
  } catch (error) {
    const reason = error instanceof Error && !("code" in error) ? error.message : "file not found or unreadable.";
    return fileRefusal(path, reason);
  } finally {
    for (const source of sources) await source.handle.close();
    if (!posted && client && files.length) await client.discard(roomId, files.map((file) => file.id));
    else if (!posted) for (const file of files) discardUnpostedRoomFile(roomId, file.id);
  }
}
