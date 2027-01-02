// Pictures and files in team rooms: room-owned blobs under opaque ids. Bytes
// stream to disk, are fsynced, and only then get a row; a room reaches a blob
// only through its row, so a crash leaves nothing the room can open.
import { createHash, randomBytes } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { mkdir, open, rename, rm, type FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline, type Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";

import { textDecoders } from "../../shared/file-text.ts";
import { groupPictureRoom } from "../../shared/group-picture.ts";
import { isVisitorId } from "../../shared/visitors.ts";
import { sniffImageMime } from "../attachments.ts";
import { byteRange } from "../byte-range.ts";
import { IMMUTABLE_CACHE } from "../compression.ts";
import { DATA_DIR } from "../config.ts";
import { oneLineName } from "../../shared/room-routing.ts";
import { hasTable, makeTable } from "../lazy-table.ts";
import { RateLimiter } from "../phone-auth.ts";
import { steadyNow } from "../../shared/steady-time.ts";
import { roomById, RoomError, roomsDatabase, type RoomFile } from "./db.ts";
import { holdRoomFiles, roomFilesBusy, roomFilesFolder, roomFilesRoot } from "./files-folder.ts";
import { picturePixels } from "./picture-size.ts";

export const IMAGE_MAX_BYTES = 100 * 1024 ** 2;
export const DOCUMENT_MAX_BYTES = 1024 ** 3;
export const ROOM_DISK_BYTES = 100 * 1024 ** 3;
const UPLOADS = 200;
const UPLOAD_WINDOW_MS = 10 * 60_000;
const UNSENT_MS = 24 * 60 * 60_000;
const HEAD_BYTES = 16;
const FILE_ID = /^[A-Za-z0-9_-]{24}$/;
const UPLOAD_ID = /^[A-Za-z0-9_-]{16,80}$/;

const ROOT = roomFilesRoot;
const roomDir = (roomId: string) => join(ROOT(), roomId);
const DB_FILE = () => join(DATA_DIR, "rooms.db");

const uploads = new RateLimiter(UPLOADS, UPLOAD_WINDOW_MS);
/** Bytes still streaming per room, so two uploads can't both take the last free space. */
const inflight = new Map<string, number>();

const statusError = (status: number, message: string) => Object.assign(new Error(message), { status });

/** A write may land short; loop until the whole chunk is on disk. */
export async function writeAll(handle: FileHandle, chunk: Buffer): Promise<void> {
  for (let at = 0; at < chunk.length;) {
    const { bytesWritten } = await handle.write(chunk, at, chunk.length - at);
    if (!bytesWritten) throw new Error("no progress");
    at += bytesWritten;
  }
}

// Opened per call, like people-only: a held handle would outlive closeRoomsDb.
const LINK_COLUMNS = "room_id TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (room_id, id)";

function withDb<T>(run: (db: DatabaseSync) => T): T {
  // db.ts owns the file, its mode, WAL and the log's files column.
  roomById("");
  const db = new DatabaseSync(DB_FILE());
  try {
    db.exec("PRAGMA synchronous = FULL");
    db.exec(`
      CREATE TABLE IF NOT EXISTS room_files (
        room_id TEXT NOT NULL,
        id TEXT NOT NULL,
        owner TEXT NOT NULL,
        upload_id TEXT,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (room_id, id),
        UNIQUE (room_id, owner, upload_id)
      );
    `);
    if (!hasTable(db, "room_file_links")) try {
      makeTable(db, "room_file_links", LINK_COLUMNS);
    } catch {
      // No room left on the drive: nothing is linked yet, and the files here still open.
      db.exec(`CREATE TEMP TABLE room_file_links (${LINK_COLUMNS})`);
    }
    return run(db);
  } finally {
    db.close();
  }
}

type FileRow = RoomFile & { owner: string };
const FILE_COLUMNS = "id, owner, name, type, bytes, sha256";
const publicFile = ({ id, name, type, bytes, sha256 }: RoomFile): RoomFile => ({ id, name, type, bytes, sha256 });

/** One room's file by id; another room's id reads as absent. */
export function roomFile(roomId: string, id: string): RoomFile | null {
  if (!FILE_ID.test(id)) return null;
  const row = withDb((db) => db.prepare(`SELECT ${FILE_COLUMNS} FROM room_files WHERE room_id = ? AND id = ?`).get(roomId, id)) as FileRow | undefined;
  return row ? publicFile(row) : null;
}

export function keepLinkedRoomFiles(roomId: string, ids: readonly string[]): void {
  withDb((db) => {
    const keep = db.prepare("INSERT OR IGNORE INTO main.room_file_links (room_id, id) VALUES (?, ?)");
    for (const id of ids) keep.run(roomId, id);
  });
}

/** The files a sender attaches: theirs, in this room. */
export function ownRoomFiles(roomId: string, owner: string, ids: readonly string[]): RoomFile[] {
  return ids.map((id) => {
    const row = FILE_ID.test(id)
      ? withDb((db) => db.prepare(`SELECT ${FILE_COLUMNS} FROM room_files WHERE room_id = ? AND id = ? AND owner = ?`).get(roomId, id, owner)) as FileRow | undefined
      : undefined;
    if (!row) throw new RoomError(404, "no such file in this room");
    return publicFile(row);
  });
}

export const ROOM_FILE_TYPES = [
  "image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf", "application/zip", "application/x-ole-storage",
  "video/mp4", "video/quicktime", "video/x-m4v", "video/webm", "audio/mp4", "audio/mpeg", "audio/wav", "text/plain",
] as const;

/** Still pictures share the ftyp box with video; they stay refused. */
const STILL_BRAND = /^(hei[cxms]|hev[cms]|mif1|msf1|avi[fs])$/;
const FTYP = { "qt  ": "video/quicktime", "M4V ": "video/x-m4v", "M4VH": "video/x-m4v", "M4A ": "audio/mp4" } as const;

function sniffMedia(head: Buffer): string | null {
  const latin = head.toString("latin1");
  if (latin.startsWith("ftyp", 4)) return STILL_BRAND.test(latin.slice(8, 12)) ? null : FTYP[latin.slice(8, 12) as keyof typeof FTYP] ?? "video/mp4";
  if (head.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return "video/webm";
  // Layer II or III only: a UTF-16 text file opens FF FE, which reads as a layer I frame.
  if (latin.startsWith("ID3") || (head[0] === 0xff && ((head[1] ?? 0) & 0xe0) === 0xe0 && [0x02, 0x04].includes((head[1] ?? 0) & 0x06))) return "audio/mpeg";
  if (latin.startsWith("RIFF") && latin.startsWith("WAVE", 8)) return "audio/wav";
  return null;
}

function sniff(head: Buffer): { type: string; max: number } {
  const image = sniffImageMime(head);
  if (image) return { type: image, max: IMAGE_MAX_BYTES };
  const latin = head.toString("latin1");
  if (latin.startsWith("%PDF-")) return { type: "application/pdf", max: DOCUMENT_MAX_BYTES };
  if (latin.startsWith("PK\x03\x04")) return { type: "application/zip", max: DOCUMENT_MAX_BYTES };
  if (head.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) return { type: "application/x-ole-storage", max: DOCUMENT_MAX_BYTES };
  const media = sniffMedia(head);
  if (media) return { type: media, max: DOCUMENT_MAX_BYTES };
  return { type: "text/plain", max: DOCUMENT_MAX_BYTES };
}

const BINARY_TEXT = /[\u0000-\u0008\u000b\u000e-\u001f\u007f]/;
const REFUSED = "only pictures, video, audio, PDF, zip, Office and text files can be shared";

/** True while the chunks so far read as text, with no control characters beyond tab, line ends and form feed; called without one at the end. */
function textCheck(head: Buffer) {
  let left = textDecoders(head);
  return (chunk?: Buffer): boolean => {
    left = left.filter((decoder) => {
      try {
        return !BINARY_TEXT.test(decoder.decode(chunk, { stream: chunk !== undefined }));
      } catch {
        return false;
      }
    });
    return left.length > 0;
  };
}

/** receive's content rules for a file read on this PC before any of it uploads: the refusal, or null. */
export function roomFileCheck() {
  const head: Buffer[] = [];
  let kind: { type: string; max: number } | null = null;
  let text: ReturnType<typeof textCheck>;
  let size = 0;
  let refused = false;
  const read = (chunk?: Buffer) => {
    if (!refused && kind!.type === "text/plain") refused = !text(chunk);
  };
  const decide = () => {
    const start = Buffer.concat(head);
    kind = sniff(start);
    text = textCheck(start);
    read(start);
  };
  return {
    add(chunk: Buffer) {
      size += chunk.length;
      if (kind) return read(chunk);
      head.push(chunk);
      if (size >= HEAD_BYTES) decide();
    },
    refusal(): string | null {
      if (!kind) decide();
      read();
      return refused ? REFUSED : size > kind!.max ? tooLarge(kind!.max) : null;
    },
  };
}

/** Display name only: no folders, no control or reserved characters. */
function cleanName(raw: string | null): string {
  const name = oneLineName((raw ?? "").split(/[\\/]/).pop()!).replace(/[<>:"|?*]/g, "").trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, "");
  return name || "file";
}

/** A PDF that is also a script must not land on a desktop as one. */
const endedAs = (name: string, endings: readonly string[]) =>
  endings.includes(name.split(".").slice(1).pop()?.toLowerCase() ?? "") ? name : `${name}.${endings[0]}`;

const used = (roomId: string) =>
  (withDb((db) => db.prepare("SELECT COALESCE(SUM(bytes), 0) AS bytes FROM room_files WHERE room_id = ?").get(roomId)) as { bytes: number }).bytes;

export function listRoomFiles(roomId: string, host: string, withDigest = false) {
  const files = withDb((db) => {
    const rows = db.prepare(`
      SELECT f.id, f.name, f.type, f.bytes, f.at, f.owner, ${withDigest ? "f.sha256," : ""} p.name AS person_name
      FROM room_files f LEFT JOIN people p ON p.room_id = f.room_id AND p.id = f.owner
      WHERE f.room_id = ? ORDER BY f.at DESC, f.rowid DESC
    `).all(roomId) as Array<{ id: string; name: string; type: string; bytes: number; at: number; owner: string; sha256?: string; person_name: string | null }>;
    // A file can appear in several posts. The first sender wins.
    const senders = new Map<string, string>();
    if (rows.some((row) => row.owner !== "host" && row.person_name === null)) {
      for (const row of db.prepare(`
        SELECT json_extract(sent.value, '$.id') AS fid, log.author_name AS author_name
        FROM log, json_each(log.files) sent WHERE log.room_id = ? AND log.files IS NOT NULL ORDER BY log.seq
      `).iterate(roomId) as Iterable<{ fid: string | null; author_name: string }>) {
        if (row.fid && !senders.has(row.fid)) senders.set(row.fid, row.author_name);
      }
    }
    return rows.map((row) => {
      const { person_name, ...file } = row;
      return { ...file, sender: row.owner === "host" ? host : person_name ?? senders.get(row.id) ?? row.owner };
    });
  }).filter(({ owner, sender }) => !(isVisitorId(owner) && sender === owner));
  return { files, used: used(roomId), capacity: ROOM_DISK_BYTES, error: roomFilesFolder().error };
}

/** What guests brought into the room since `after`. */
export const visitorFileBytes = (roomId: string, after: number): number =>
  (withDb((db) => db.prepare("SELECT COALESCE(SUM(bytes), 0) AS bytes FROM room_files WHERE room_id = ? AND substr(owner, 1, 8) = 'visitor-' AND at > ?").get(roomId, after)) as { bytes: number }).bytes;

const deletionCounts = new WeakMap<DatabaseSync, { version: string; counts: Map<string, number> }>();

export function roomFilesState(roomId: string, seen?: number) {
  const db = roomsDatabase();
  const error = roomFilesFolder().error;
  if (seen === undefined) {
    const deleted = db.prepare("SELECT id FROM room_file_deletions WHERE room_id = ?").all(roomId) as Array<{ id: string }>;
    return { deleted: deleted.map((file) => file.id), error };
  }
  // data_version covers other connections. total_changes covers writes on the rooms handle itself.
  const row = db.prepare("SELECT data_version, total_changes() AS writes FROM pragma_data_version").get()!;
  const version = `${row.data_version}:${row.writes}`;
  let saved = deletionCounts.get(db);
  if (saved?.version !== version) {
    saved = { version, counts: new Map() };
    deletionCounts.set(db, saved);
  }
  if (saved.counts.get(roomId) === seen) return { deleted: [], count: seen, error };
  const { ids, count } = readDeletions(db, roomId, seen, Infinity);
  saved.counts.set(roomId, count);
  return { deleted: ids, count, error };
}

/** Newest first, past the `seen` count a teammate holds (a higher one gets all), capped so the frame stays under a teammate's frame limit. */
export function deletedRoomFiles(roomId: string, seen = 0): { ids: string[]; count: number } {
  return withDb((db) => readDeletions(db, roomId, seen, 5000));
}

function readDeletions(db: DatabaseSync, roomId: string, seen: number, maximum: number) {
  // One snapshot, so a delete between the two reads can't push an unseen id out of the limit.
  db.exec("BEGIN");
  try {
    const { count } = db.prepare("SELECT COUNT(*) AS count FROM room_file_deletions WHERE room_id = ?").get(roomId) as { count: number };
    const fresh = Math.min(maximum, seen > count ? count : count - seen);
    const ids = fresh ? db.prepare("SELECT id FROM room_file_deletions WHERE room_id = ? ORDER BY rowid DESC LIMIT ?").all(roomId, fresh) as Array<{ id: string }> : [];
    return { ids: ids.map((file) => file.id), count };
  } finally {
    db.exec("COMMIT");
  }
}

export async function deleteRoomFile(roomId: string, id: string): Promise<void> {
  const release = holdRoomFiles();
  try {
    if (!FILE_ID.test(id)) throw statusError(404, "not found");
    await rm(join(roomDir(roomId), id), { force: true });
    withDb((db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("INSERT OR IGNORE INTO room_file_deletions (room_id, id) VALUES (?, ?)").run(roomId, id);
        db.prepare("DELETE FROM room_files WHERE room_id = ? AND id = ?").run(roomId, id);
        db.prepare("DELETE FROM room_file_links WHERE room_id = ? AND id = ?").run(roomId, id);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    });
  } finally {
    release();
  }
}

export function discardUnpostedRoomFile(roomId: string, id: string, owner?: string): void {
  if (!FILE_ID.test(id)) return;
  const release = holdRoomFiles();
  try {
    withDb((db) => {
      const unposted = db.prepare(`
        SELECT 1 FROM room_files WHERE room_id = ? AND id = ? AND owner = COALESCE(?, owner) AND NOT EXISTS (
          SELECT 1 FROM log, json_each(log.files) AS sent
          WHERE log.room_id = room_files.room_id AND json_extract(sent.value, '$.id') = room_files.id
        ) AND NOT EXISTS (SELECT 1 FROM room_file_links link WHERE link.room_id = room_files.room_id AND link.id = room_files.id)
      `).get(roomId, id, owner ?? null);
      if (!unposted) return;
      rmSync(join(roomDir(roomId), id), { force: true });
      db.prepare("DELETE FROM room_files WHERE room_id = ? AND id = ?").run(roomId, id);
    });
  } finally {
    release();
  }
}

export interface Upload {
  /** "host" or a person id. */
  owner: string;
  name: string | null;
  /** Required: a resent upload after a lost reply must find the first one. */
  uploadId: string | null;
  /** Rechecked once the bytes are on disk, before the row: the uploader may have been removed meanwhile. */
  still?: () => boolean;
  /** False for a teammate build that fails a whole room on video or audio entries. */
  media?: boolean;
  /** A person's own pick: a kind the sniffer doesn't know is kept as a plain download instead of refused. */
  any?: boolean;
  /** The only kinds this sender may bring, each with the endings its name may have and its size. Without a kind, `max` is the largest of all. */
  only?: { endings: Readonly<Record<string, readonly string[]>>; max(type?: string): number; pixels: number };
}

type Received = { ok: true; bytes: number; sha256: string; type: string } | { ok: false; status: number; error: string };

/** Streams the body into `file`, cut at the first byte past a limit. Never buffered whole. */
function receive(req: Readable, file: string, roomId: string, base: number, counted: { bytes: number }, media: boolean, any: boolean, only: Upload["only"]): Promise<Received> {
  if (req.destroyed || req.readableEnded) return Promise.resolve({ ok: false, status: 400, error: "upload aborted" });
  return new Promise((resolve) => {
    const hash = createHash("sha256");
    let head: Buffer[] | null = [];
    let kind: { type: string; max: number } | null = null;
    let text: ReturnType<typeof textCheck>;
    let size = 0;
    let done = false;
    const opened = open(file, "wx", 0o600);
    let writes: Promise<unknown> = opened;
    writes.catch(() => {});
    const finish = (result: Received) => {
      if (done) return;
      done = true;
      req.resume();
      void (async () => {
        const handle = await opened.catch(() => null);
        try {
          await writes;
          if (result.ok) await handle!.sync();
        } finally {
          await handle?.close();
        }
      })().then(() => resolve(result), () => resolve({ ok: false, status: 500, error: "couldn't save the file" }));
    };
    const fail = (status: number, error: string) => finish({ ok: false, status, error });
    const known = (chunk?: Buffer) => {
      if (kind!.type !== "text/plain" || text(chunk)) return true;
      // Installed teammate builds drop the whole room on a type outside ROOM_FILE_TYPES.
      if (any) kind!.type = "application/zip";
      return any;
    };
    const write = (chunk: Buffer) => {
      if (done) return;
      hash.update(chunk);
      if (!known(chunk)) return fail(415, REFUSED);
      req.pause();
      writes = writes.then(async () => {
        await writeAll(await opened, chunk);
      });
      writes.then(() => req.resume(), () => fail(500, "couldn't save the file"));
    };
    const decide = () => {
      const start = Buffer.concat(head!);
      kind = sniff(start);
      text = textCheck(start);
      head = null;
      if ((!media && /^(video|audio)\//.test(kind.type)) || (only && !Object.hasOwn(only.endings, kind.type))) return fail(415, REFUSED);
      if (only) kind.max = only.max(kind.type);
      write(start);
    };
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      counted.bytes += chunk.length;
      inflight.set(roomId, (inflight.get(roomId) ?? 0) + chunk.length);
      if (base + inflight.get(roomId)! > ROOM_DISK_BYTES) return fail(507, "this room is out of space for files");
      if (size > (only?.max() ?? DOCUMENT_MAX_BYTES) || (kind && size > kind.max)) return fail(413, tooLarge(kind?.max ?? DOCUMENT_MAX_BYTES));
      if (head) {
        head.push(chunk);
        if (size < HEAD_BYTES) return;
        decide();
        if (size > kind!.max) return fail(413, tooLarge(kind!.max));
        return;
      }
      write(chunk);
    });
    req.on("end", () => {
      if (done) return;
      if (!size) return fail(400, "file is empty");
      if (head) decide();
      if (done) return;
      if (!known()) return fail(415, REFUSED);
      void writes.then(() => finish({ ok: true, bytes: size, sha256: hash.digest("hex"), type: kind!.type }), () => fail(500, "couldn't save the file"));
    });
    req.on("error", () => fail(400, "upload aborted"));
    req.on("close", () => {
      if (!req.readableEnded) fail(400, "upload aborted");
    });
  });
}

const tooLarge = (max: number) => (max === IMAGE_MAX_BYTES ? "pictures can be up to 100 MB" : "files can be up to 1 GB");

/** Durable before the reply: bytes fsynced and renamed into place, then the row committed. */
export function saveRoomFile(req: IncomingMessage, roomId: string, upload: Upload): Promise<RoomFile> {
  return saveRoomStream(req, Number(req.headers["content-length"] ?? 0), roomId, upload);
}

export async function saveRoomStream(req: Readable, length: number, roomId: string, upload: Upload): Promise<RoomFile> {
  const release = holdRoomFiles();
  try {
    return await saveFile(req, length, roomId, upload);
  } finally {
    release();
  }
}

/** A file on this PC, taken in under the same checks and limits as an upload. */
export async function copyRoomFile(path: string, roomId: string, upload: Upload): Promise<RoomFile> {
  // opened before any await, so an unreadable file is a refusal, not an unhandled stream error
  const handle = await open(path, "r").catch(() => null);
  const size = handle && await handle.stat().then((info) => (info.isFile() ? info.size : null), () => null);
  if (!handle || size === null) {
    await handle?.close();
    throw statusError(404, "file not found");
  }
  const release = holdRoomFiles();
  try {
    const kept = withDb((db) => db.prepare(`SELECT ${FILE_COLUMNS} FROM room_files WHERE room_id = ? AND owner = ? AND upload_id = ?`).get(roomId, upload.owner, upload.uploadId) as FileRow | undefined);
    if (!kept) return await saveFile(handle.createReadStream({ autoClose: false }), size, roomId, upload);
    // a retry reuses its earlier copy before asking the room for space again
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk as Buffer);
    if (hash.digest("hex") !== kept.sha256) throw statusError(409, "uploadId was used for another file");
    return publicFile(kept);
  } finally {
    await handle.close();
    release();
  }
}

interface WaitingFiles {
  dir: string;
  used: number;
  keep(file: RoomFile): RoomFile;
}

export async function saveFile(req: Readable, length: number, roomId: string, upload: Upload, waiting?: WaitingFiles): Promise<RoomFile> {
  if (upload.uploadId === null || !UPLOAD_ID.test(upload.uploadId)) throw statusError(400, "bad uploadId");
  if (!uploads.take(`${roomId}\n${upload.owner}`)) throw statusError(429, "too many files at once, try again in a few minutes");
  if (length > (upload.only?.max() ?? DOCUMENT_MAX_BYTES)) throw statusError(413, tooLarge(DOCUMENT_MAX_BYTES));
  const base = waiting?.used ?? used(roomId);
  const free = ROOM_DISK_BYTES - base - (inflight.get(roomId) ?? 0);
  if (free <= 0 || length > free) throw statusError(507, "this room is out of space for files");
  const id = randomBytes(18).toString("base64url");
  const dir = waiting?.dir ?? roomDir(roomId);
  const temp = join(dir, `.${id}.tmp`);
  const counted = { bytes: 0 };
  let received: Received;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    received = await receive(req, temp, roomId, base, counted, upload.media !== false, upload.any === true, upload.only);
    if (received.ok && upload.only && received.type.startsWith("image/") && await picturePixels(temp, received.type) > upload.only.pixels) received = { ok: false, status: 415, error: REFUSED };
  } catch {
    received = { ok: false, status: 500, error: "couldn't save the file" };
  } finally {
    const left = (inflight.get(roomId) ?? 0) - counted.bytes;
    if (left > 0) inflight.set(roomId, left);
    else inflight.delete(roomId);
  }
  if (!received.ok) {
    await rm(temp, { force: true }).catch(() => {});
    throw statusError(received.status, received.error);
  }
  const blob = join(dir, id);
  try {
    if (upload.still && !upload.still()) throw statusError(401, "unauthorized");
    await rename(temp, blob);
    await syncDir(dir);
    const name = upload.only ? endedAs(cleanName(upload.name), upload.only.endings[received.type]!) : cleanName(upload.name);
    // Audio-only mp4s often carry the isom brand; the name only picks audio over video, never whether a file is taken.
    const type = received.type === "video/mp4" && /\.m4a$/i.test(name) ? "audio/mp4" : received.type;
    const file: FileRow = { id, owner: upload.owner, name, type, bytes: received.bytes, sha256: received.sha256 };
    const kept = waiting ? waiting.keep(publicFile(file)) : withDb((db) => {
      const room = db.prepare("SELECT COALESCE(SUM(bytes), 0) AS bytes FROM room_files WHERE room_id = ?").get(roomId) as { bytes: number };
      if (room.bytes + file.bytes > ROOM_DISK_BYTES && !db.prepare("SELECT 1 FROM room_files WHERE room_id = ? AND owner = ? AND upload_id = ?").get(roomId, file.owner, upload.uploadId)) {
        return null;
      }
      const inserted = db.prepare(`
        INSERT INTO room_files (room_id, id, owner, upload_id, name, type, bytes, sha256, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (room_id, owner, upload_id) DO NOTHING
      `).run(roomId, id, file.owner, upload.uploadId, file.name, file.type, file.bytes, file.sha256, steadyNow()).changes;
      return inserted ? file : db.prepare(`SELECT ${FILE_COLUMNS} FROM room_files WHERE room_id = ? AND owner = ? AND upload_id = ?`).get(roomId, upload.owner, upload.uploadId) as unknown as FileRow;
    });
    if (!kept) {
      await rm(blob, { force: true });
      throw statusError(507, "this room is out of space for files");
    }
    if (kept.id === id) return publicFile(kept);
    await rm(blob, { force: true });
    if (kept.sha256 !== file.sha256) throw statusError(409, "uploadId was used for another file");
    return publicFile(kept);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    if ((error as { status?: number }).status) throw error;
    await rm(blob, { force: true }).catch(() => {});
    throw statusError(500, "couldn't save the file");
  }
}

/** Windows can't fsync a folder (EPERM); there the rename is as durable as it gets. */
async function syncDir(dir: string): Promise<void> {
  try {
    const handle = await open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!["EPERM", "EISDIR", "EINVAL"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

/** Pictures preview inline; media keeps its type for playback. */
function fileHeaders(file: RoomFile, preview: boolean, keep: boolean): Record<string, string> {
  const image = file.type.startsWith("image/");
  const media = /^(video|audio)\//.test(file.type);
  const name = oneLineName(file.name.split(/[\\/]/).pop()!) || "file";
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return {
    "content-type": image || media ? file.type : "application/octet-stream",
    "content-length": String(file.bytes),
    "content-disposition": `${preview ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    "x-content-type-options": "nosniff",
    "x-content-sha256": file.sha256,
    "content-security-policy": "default-src 'none'; sandbox",
    // A file id is never reused, so any image preview can paint from cache while the server is still busy booting.
    "cache-control": keep ? IMMUTABLE_CACHE : "no-store",
  };
}

/** Streams a blob at `path`; false (nothing written) when it can't be opened. */
export async function sendBlob(req: IncomingMessage, res: ServerResponse, path: string, file: RoomFile, preview: boolean, keep = preview): Promise<boolean> {
  if (preview && !file.type.startsWith("image/")) return false;
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, "r");
    if ((await handle.stat()).size !== file.bytes) throw new Error("size");
  } catch {
    await handle?.close();
    return false;
  }
  // A viewer closed while the file opened has no one left to answer, and a pipe to it would throw.
  if (res.destroyed) {
    await handle.close();
    return true;
  }
  const range = byteRange(req.headers.range, file.bytes);
  if (range === "bad") {
    await handle.close();
    res.writeHead(416, { "content-range": `bytes */${file.bytes}`, "accept-ranges": "bytes" });
    res.end();
    return true;
  }
  const start = range === "all" ? 0 : range.start;
  const end = range === "all" ? file.bytes - 1 : range.end;
  res.writeHead(range === "all" ? 200 : 206, {
    ...fileHeaders(file, preview, keep),
    "content-length": String(end - start + 1),
    "accept-ranges": "bytes",
    ...(range === "all" ? {} : { "content-range": `bytes ${start}-${end}/${file.bytes}` }),
  });
  if (file.bytes === 0) {
    await handle.close();
    res.end();
  } else pipeline(handle.createReadStream({ start, end }), res, () => {});
  return true;
}

export const roomFilePath = (roomId: string, id: string) => join(roomDir(roomId), id);

/** The ACL is the caller's; this only resolves an id inside one room. `keep`: the browser may hold the picture for good. */
export function serveRoomFile(req: IncomingMessage, res: ServerResponse, roomId: string, id: string, preview: boolean, keep = preview): Promise<boolean> {
  const release = holdRoomFiles();
  res.once("close", release);
  const file = roomFile(roomId, id);
  return file ? sendBlob(req, res, join(roomDir(roomId), file.id), file, preview, keep) : Promise.resolve(false);
}

// Only the current picture follows a private group into its shared room.
export function shareGroupPicture(groupId: string, picture: string, roomId: string) {
  const local = groupPictureRoom({ id: groupId });
  const file = roomFile(local, picture);
  if (!file || roomFile(roomId, picture)) return;
  const release = holdRoomFiles();
  try {
    mkdirSync(roomDir(roomId), { recursive: true, mode: 0o700 });
    copyFileSync(join(roomDir(local), file.id), join(roomDir(roomId), file.id), constants.COPYFILE_FICLONE);
    withDb(db => db.prepare(`
      INSERT INTO room_files (room_id, id, owner, name, type, bytes, sha256, at)
      SELECT ?, id, owner, name, type, bytes, sha256, at FROM room_files WHERE room_id = ? AND id = ?
    `).run(roomId, local, file.id));
  } finally {
    release();
  }
}

/** A list that is missing or unreadable says nothing about which pictures are in use. */
export function sweepRoomFilesOnStart(store: { groupsFile: "loaded" | "missing" | "unreadable"; groups: Parameters<typeof sweepRoomFiles>[0] }): void {
  if (store.groupsFile === "loaded") sweepRoomFiles(store.groups);
}

/** On start: half-written uploads, blobs without a row, and day-old uploads no message took. */
export function sweepRoomFiles(groups: readonly { id: string; hosted?: { roomId: string }; picture?: string }[] = []): void {
  try {
    if (roomFilesBusy() || !existsSync(ROOT())) return;
    const cutoff = steadyNow() - UNSENT_MS;
    withDb((db) => {
      const stale = db.prepare("SELECT 1 FROM room_files WHERE at < ?").get(cutoff) ? db.prepare(`
        SELECT room_id, id FROM room_files WHERE at < ?
        EXCEPT SELECT log.room_id, json_extract(sent.value, '$.id')
          FROM log, json_each(log.files) AS sent WHERE log.files IS NOT NULL
        EXCEPT SELECT room_id, id FROM room_file_links
      `).all(cutoff) as Array<{ room_id: string; id: string }> : [];
      const rooms = new Set((db.prepare("SELECT id FROM rooms UNION SELECT room_id AS id FROM room_files").all() as Array<{ id: string }>).map((room) => room.id));
      const drop = db.prepare("DELETE FROM room_files WHERE room_id = ? AND id = ?");
      for (const row of stale) {
        if (!groups.some((group) => groupPictureRoom(group) === row.room_id && group.picture === row.id)) drop.run(row.room_id, row.id);
      }
      const known = db.prepare("SELECT 1 FROM room_files WHERE room_id = ? AND id = ?");
      for (const roomId of readdirSync(ROOT())) {
        if (!rooms.has(roomId)) continue;
        try {
          for (const name of readdirSync(roomDir(roomId))) {
            if (!FILE_ID.test(name) || !known.get(roomId, name)) rmSync(join(roomDir(roomId), name), { force: true, recursive: true });
          }
        } catch {}
      }
    });
  } catch {}
}
