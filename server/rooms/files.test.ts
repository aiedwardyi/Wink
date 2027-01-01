import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, ReadStream, statSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { removeTestData, testHome } from "../testing/test-home.ts";

import { attachmentExists, ATTACHMENTS_DIR, readAttachment } from "../attachments.ts";
import { DATA_DIR } from "../config.ts";
import { addPerson, appendRoomEntry, closeRoomsDb, createRoom, recentRoomEntries } from "./db.ts";
import { FILE_PATH, fileIdsOf, fileRoute } from "./file-routes.ts";
import { deletedRoomFiles, keepLinkedRoomFiles, listRoomFiles, ownRoomFiles, ROOM_DISK_BYTES, roomFileCheck, roomFilesState, saveRoomStream, sweepRoomFiles, sweepRoomFilesOnStart } from "./files.ts";
import { moveRoomFiles, roomFilesBusy, roomFilesRoot } from "./files-folder.ts";

const disk = vi.hoisted(() => ({ shortWrites: false, failSync: null as { path: string; code: string } | null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const open = async (...args: Parameters<typeof fs.open>) => {
    const fail = disk.failSync;
    if (fail && String(args[0]) === fail.path) {
      return { sync: () => Promise.reject(Object.assign(new Error("sync failed"), { code: fail.code })), close: () => Promise.resolve() };
    }
    return new Proxy(await fs.open(...args), {
      get(target, key) {
        if (key === "write" && disk.shortWrites) return (buffer: Buffer, offset = 0, length = buffer.length - offset) => target.write(buffer, offset, Math.min(length, 7));
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  return { ...fs, open };
});

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  json: any;
}

let server: Server;
let port = 0;
const replies: Reply[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const match = FILE_PATH.exec(url.pathname);
    if (!match) return void res.writeHead(404).end();
    void fileRoute(match, req, res, url, match[1]!, String(req.headers["x-owner"] ?? "host"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  closeRoomsDb();
  removeTestData(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  replies.length = 0;
});

afterEach(() => {
  closeRoomsDb();
  vi.restoreAllMocks();
});

function call(method: string, path: string, init: { body?: Buffer | Buffer[]; owner?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  const chunks = init.body === undefined ? [] : Array.isArray(init.body) ? init.body : [init.body];
  const headers: Record<string, string> = { "x-owner": init.owner ?? "host", ...init.headers };
  if (!Array.isArray(init.body) && init.body) headers["content-length"] ??= String(init.body.length);
  return new Promise((resolve, reject) => {
    let done: (() => void) | null = null;
    const req = request({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const parts: Buffer[] = [];
      done = () => {
        done = () => {};
        const body = Buffer.concat(parts);
        let json: unknown = null;
        try {
          json = JSON.parse(body.toString("utf8"));
        } catch {}
        const reply = { status: res.statusCode ?? 0, headers: res.headers, body, json };
        replies.push(reply);
        resolve(reply);
      };
      res.on("data", (chunk: Buffer) => parts.push(chunk));
      res.on("end", () => done!());
      res.on("error", () => done!());
    });
    // A refused body is cut by the server while it is still going out.
    req.on("error", (error) => (done ? done() : reject(error)));
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

const upload = (roomId: string, body: Buffer | Buffer[], query: Record<string, string> = {}, owner?: string) =>
  call("POST", `/rooms/${roomId}/files?${new URLSearchParams({ uploadId: newUploadId(), ...query })}`, { body, owner });
const newUploadId = () => randomBytes(12).toString("base64url");

const png = (size: number) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(size - 8)]);
const ftyp = (brand: string) => Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from(`ftyp${brand}`, "latin1"), randomBytes(40)]);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const roomDir = (roomId: string) => join(DATA_DIR, "room-files", roomId);
const rows = (roomId: string) => {
  const db = new DatabaseSync(join(DATA_DIR, "rooms.db"));
  try {
    return db.prepare("SELECT id, owner, upload_id FROM room_files WHERE room_id = ?").all(roomId);
  } finally {
    db.close();
  }
};
const exec = (sql: string, ...values: Array<string | number>) => {
  const db = new DatabaseSync(join(DATA_DIR, "rooms.db"));
  try {
    db.prepare(sql).run(...values);
  } finally {
    db.close();
  }
};

it("sends missed deletions to the host, including a new room with a smaller count", () => {
  const room = createRoom("Team").id;
  exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 5001)
    INSERT INTO room_file_deletions SELECT ?, 'file-' || i FROM ids`, room);
  expect(roomFilesState(room).deleted).toHaveLength(5001);
  expect(roomFilesState(room, 0).deleted).toHaveLength(5001);
  expect(deletedRoomFiles(room).ids).toHaveLength(5000);
  expect(roomFilesState(room, 5001).deleted).toHaveLength(0);
  exec("INSERT INTO room_file_deletions VALUES (?, 'last')", room);
  expect(roomFilesState(room, 5001)).toEqual({ deleted: ["last"], count: 5002, error: null });
  exec("DELETE FROM room_file_deletions WHERE room_id = ? AND id != 'last'", room);
  expect(roomFilesState(room, 5002)).toEqual({ deleted: ["last"], count: 1, error: null });
  expect(roomFilesState(room, 1).deleted).toEqual([]);
});

const fileId = (n: number) => `f${String(n).padStart(23, "0")}`;
const putFile = (room: string, n: number, owner: string, at = 1) =>
  exec("INSERT INTO room_files (room_id, id, owner, name, type, bytes, sha256, at) VALUES (?, ?, ?, 'pic.png', 'image/png', 1000, ?, ?)", room, fileId(n), owner, "0".repeat(64), at);
const postFiles = (room: string, name: string, ...ids: number[]) =>
  appendRoomEntry(room, { author: { kind: "person", id: "former", name }, text: "사진", files: ids.map(n => ({ id: fileId(n), name: "pic.png", type: "image/png", bytes: 1000, sha256: "0".repeat(64) })) });

// A single SQL statement can still visit each attachment once per result.
function countFileReads() {
  const prepare = DatabaseSync.prototype.prepare;
  const ids: string[] = [];
  vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
    if (sql.includes("json_each")) this.function("json_extract", (value, path) => {
      expect(path).toBe("$.id");
      const { id } = JSON.parse(String(value));
      ids.push(id);
      return id;
    });
    return prepare.call(this, sql);
  });
  return ids;
}

it("reads each file reference once for past senders and keeps the first name in this room", () => {
  const room = createRoom("Team").id;
  const other = createRoom("Other").id;
  const mina = addPerson(room, "민아", ["Edward"]);
  listRoomFiles(room, "Edward");
  for (const [i, owner] of ["host", mina.id, "gone", "visitor-one", "visitor-two", "gone", "left"].entries()) putFile(room, i, owner);
  postFiles(other, "Other", 2);
  postFiles(room, "Original", 1, 2);
  postFiles(room, "손님", 3);
  postFiles(room, "Later", 2, 5);
  const reads = countFileReads();
  const { files, used } = listRoomFiles(room, "Edward", true);
  expect(files.map(({ id, sender }) => [id, sender])).toEqual([
    [fileId(6), "left"], [fileId(5), "Later"], [fileId(3), "손님"],
    [fileId(2), "Original"], [fileId(1), "민아"], [fileId(0), "Edward"],
  ]);
  expect(files[0]).toMatchObject({ owner: "left", bytes: 1000, at: 1, sha256: "0".repeat(64) });
  expect(used).toBe(7000);
  expect(reads.sort()).toEqual([1, 2, 2, 3, 5].map(fileId));
});

it("sweeps old uploads once across rooms without losing posts, links or either kind of group picture", () => {
  const a = createRoom("A").id;
  const b = createRoom("B").id;
  const local = "local-private";
  listRoomFiles(a, "Edward");
  const groups = [{ id: "team", hosted: { roomId: a }, picture: fileId(3) }, { id: "private", picture: fileId(0) }];
  for (const room of [a, b, local]) {
    mkdirSync(roomDir(room), { recursive: true });
    for (let i = 0; i < 6; i++) {
      putFile(room, i, "host", i === 5 ? Date.now() : 1);
      writeFileSync(join(roomDir(room), fileId(i)), room);
    }
  }
  postFiles(a, "민아", 0, 1);
  postFiles(a, "Jun", 1);
  postFiles(b, "Mina", 3);
  keepLinkedRoomFiles(a, [fileId(2)]);
  keepLinkedRoomFiles(b, [fileId(0)]);
  const reads = countFileReads();
  sweepRoomFiles(groups);
  for (const [room, ids] of [[a, [0, 1, 2, 3, 5]], [b, [0, 3, 5]], [local, [0, 5]]] as const) {
    expect(rows(room).map(row => row.id).sort()).toEqual(ids.map(fileId));
    expect(readdirSync(roomDir(room)).sort()).toEqual(ids.map(fileId));
    for (const id of ids) expect(readFileSync(join(roomDir(room), fileId(id)), "utf8")).toBe(room);
  }
  expect(reads.sort()).toEqual([0, 1, 1, 3].map(fileId));
});

it.each(["missing", "unreadable", "loaded"] as const)("sweeps on start only against a group list it could read (%s)", (groupsFile) => {
  const room = "local-private";
  listRoomFiles(createRoom("A").id, "Edward");
  mkdirSync(roomDir(room), { recursive: true });
  putFile(room, 0, "host", 1);
  writeFileSync(join(roomDir(room), fileId(0)), "picture");
  sweepRoomFilesOnStart({ groupsFile, groups: [] });
  expect(rows(room).map(row => row.id)).toEqual(groupsFile === "loaded" ? [] : [fileId(0)]);
  expect(existsSync(join(roomDir(room), fileId(0)))).toBe(groupsFile !== "loaded");
});

describe("room file types", () => {
  it("are sniffed from the bytes, never the name or the declared type", async () => {
    const room = createRoom("Team").id;
    const cases: Array<[Buffer, string]> = [
      [png(64), "image/png"],
      [Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...randomBytes(60)]), "image/jpeg"],
      [Buffer.from("%PDF-1.7\n...", "latin1"), "application/pdf"],
      [Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), randomBytes(40)]), "application/zip"],
      [ftyp("isom"), "video/mp4"],
      [ftyp("qt  "), "video/quicktime"],
      [ftyp("M4V "), "video/x-m4v"],
      [ftyp("M4A "), "audio/mp4"],
      [Buffer.from([0x1a, 0x45, 0xdf, 0xa3, ...randomBytes(60)]), "video/webm"],
      [Buffer.from([0x49, 0x44, 0x33, 0x04, ...randomBytes(60)]), "audio/mpeg"],
      [Buffer.from([0xff, 0xfb, 0x90, 0x64, ...randomBytes(60)]), "audio/mpeg"],
      [Buffer.concat([Buffer.from("RIFF"), randomBytes(4), Buffer.from("WAVEfmt "), randomBytes(40)]), "audio/wav"],
      [Buffer.from("name,amount\n김민아,3\n", "utf8"), "text/plain"],
      [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'), "text/plain"],
    ];
    for (const [bytes, type] of cases) {
      const res = await call("POST", `/rooms/${room}/files?uploadId=${newUploadId()}&name=${encodeURIComponent("photo.png")}`, { body: bytes, headers: { "content-type": "image/png" } });
      expect(res.status).toBe(200);
      expect(res.json.file).toEqual({ id: expect.stringMatching(/^[A-Za-z0-9_-]{24}$/), name: "photo.png", type, bytes: bytes.length, sha256: sha(bytes) });
    }
    expect(await upload(room, Buffer.alloc(0))).toMatchObject({ status: 400, json: { error: "file is empty" } });
    expect(rows(room)).toHaveLength(cases.length);
  });

  const head = (...bytes: number[]) => Buffer.concat([Buffer.from(bytes), Buffer.alloc(8), randomBytes(200)]);
  const latin = (text: string) => head(...Buffer.from(text, "latin1"));
  const others: Array<[string, Buffer]> = [
    ["photos.7z", head(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c)], ["photos.rar", latin("Rar!\x1a\x07\x01\x00")], ["logs.tar.gz", head(0x1f, 0x8b, 0x08)],
    ["setup.exe", latin("MZ\x90\x00")], ["poster.psd", latin("8BPS\x00\x01")], ["brand.ttf", head(0, 1, 0, 0)], ["brand.woff2", latin("wOF2\x00\x01")],
    ["IMG_0001.HEIC", ftyp("heic")], ["photo.avif", ftyp("avif")], ["app.ico", head(0, 0, 1, 0)], ["clip.avi", latin("RIFF\x00\x01\x00\x00AVI LIST")],
    ["clip.wmv", head(0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11)], ["memo.ogg", latin("OggS\x00\x02")], ["song.flac", latin("fLaC\x00\x00\x00\x22")],
    ["short.bin", Buffer.from([0x68, 0x69, 0x00])],
  ];
  it.each(others)("take %s from a person as a plain download with its own name and bytes", async (name, bytes) => {
    const room = createRoom("Team").id;
    const { file } = (await upload(room, bytes, { name }, "p1")).json;
    expect(file).toMatchObject({ name, type: "application/zip", bytes: bytes.length, sha256: sha(bytes) });
    const got = await call("GET", `/rooms/${room}/files/${file.id}`);
    expect(got.body.equals(bytes)).toBe(true);
    expect(got.headers).toMatchObject({ "content-type": "application/octet-stream", "x-content-type-options": "nosniff", "content-disposition": `attachment; filename="${name}"; filename*=UTF-8''${name}` });
    expect((await call("GET", `/rooms/${room}/files/${file.id}/preview`)).status).toBe(404);
  });

  it.each(others)("refuse %s that no person picked, keeping nothing", async (name, bytes) => {
    const room = createRoom("Team").id;
    await expect(saveRoomStream(Readable.from([bytes]), bytes.length, room, { owner: "host", name, uploadId: newUploadId() }))
      .rejects.toMatchObject({ status: 415, message: "only pictures, video, audio, PDF, zip, Office and text files can be shared" });
    expect(rows(room)).toEqual([]);
    expect(readdirSync(roomDir(room))).toEqual([]);
  });

  it("take a file that turns binary after megabytes of text, from the first byte to the last", async () => {
    const room = createRoom("Team").id;
    const chunks = [...Array.from({ length: 4 }, () => Buffer.alloc(1024 * 1024, "log line\n")), Buffer.from([0, 1, 2, 3]), Buffer.alloc(1024 * 1024, "more\n")];
    const { file } = (await upload(room, chunks, { name: "trace.log" })).json;
    expect(file).toMatchObject({ name: "trace.log", type: "application/zip", sha256: sha(Buffer.concat(chunks)) });
    expect(sha(readFileSync(join(roomDir(room), file.id)))).toBe(file.sha256);
  });

  it("take an isom .m4a as audio and a UTF-16 text file as text", async () => {
    const room = createRoom("Team").id;
    expect((await upload(room, ftyp("isom"), { name: "voice memo.m4a" })).json.file).toMatchObject({ type: "audio/mp4" });
    expect((await upload(room, ftyp("isom"), { name: "clip.mp4" })).json.file).toMatchObject({ type: "video/mp4" });
    expect(await upload(room, Buffer.from("﻿meeting notes\r\n", "utf16le"), { name: "notes.txt" })).toMatchObject({ status: 200, json: { file: { type: "text/plain" } } });
  });

  // 이름,금액 and 김민아,3 as Korean Excel saves them
  const cp949 = Buffer.concat([Buffer.from([0xc0, 0xcc, 0xb8, 0xa7, 0x2c, 0xb1, 0xdd, 0xbe, 0xd7, 0x0d, 0x0a, 0xb1, 0xe8, 0xb9, 0xce, 0xbe, 0xc6, 0x2c, 0x33, 0x0d, 0x0a]), Buffer.from("plain\r\n")]);
  const utf16 = Buffer.from("\ufeff이름,금액\r\n김민아,3\r\n", "utf16le");
  it.each([["a Korean Excel CSV", cp949], ["UTF-16 text", utf16], ["big-endian UTF-16 text", Buffer.from(utf16).swap16()]])("take %s with its bytes unchanged, wherever the chunks end", async (_kind, bytes) => {
    const room = createRoom("Team").id;
    for (const cut of [bytes.length, 1, 17]) {
      const chunks = Array.from({ length: Math.ceil(bytes.length / cut) }, (_, at) => bytes.subarray(at * cut, (at + 1) * cut));
      const { file } = (await upload(room, chunks, { name: "list.csv" })).json;
      expect(file).toMatchObject({ name: "list.csv", type: "text/plain", sha256: sha(bytes) });
      expect((await call("GET", `/rooms/${room}/files/${file.id}`)).body.equals(bytes)).toBe(true);
      const check = roomFileCheck();
      chunks.forEach((chunk) => check.add(chunk));
      expect(check.refusal()).toBeNull();
    }
  });

  it("keep broken or binary bytes under a text name as a download, which a bot can't share", async () => {
    const room = createRoom("Team").id;
    for (const bytes of [cp949.subarray(0, 1), Buffer.concat([cp949, Buffer.from([0])]), Buffer.concat([cp949, Buffer.from([0xff, 0xff])]), utf16.subarray(0, -1), Buffer.concat([utf16, Buffer.from([1, 0])])]) {
      expect((await upload(room, bytes, { name: "list.csv" })).json.file).toMatchObject({ name: "list.csv", type: "application/zip", sha256: sha(bytes) });
      const check = roomFileCheck();
      check.add(bytes);
      expect(check.refusal()).not.toBeNull();
    }
  });

  it("serve pictures under their fixed type, inline only as a preview, and everything else as a download", async () => {
    const room = createRoom("Team").id;
    const picture = png(500);
    const image = (await upload(room, picture, { name: "cat.png" })).json.file;
    const svg = (await upload(room, Buffer.from("<svg><script>alert(1)</script></svg>"), { name: "x.svg" })).json.file;
    const safe = { "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox", "cache-control": "no-store" };
    const download = await call("GET", `/rooms/${room}/files/${image.id}`);
    expect(download.body.equals(picture)).toBe(true);
    expect(download.headers).toMatchObject({ ...safe, "content-type": "image/png", "content-disposition": expect.stringMatching(/^attachment;/) });
    const preview = await call("GET", `/rooms/${room}/files/${image.id}/preview`);
    expect(preview.headers).toMatchObject({ ...safe, "cache-control": "private, max-age=31536000, immutable", "content-type": "image/png", "content-disposition": expect.stringMatching(/^inline;/) });
    const text = await call("GET", `/rooms/${room}/files/${svg.id}`);
    expect(text.headers).toMatchObject({ ...safe, "content-type": "application/octet-stream", "content-disposition": expect.stringMatching(/^attachment;/) });
    expect((await call("GET", `/rooms/${room}/files/${svg.id}/preview`)).status).toBe(404);
    const clip = ftyp("isom");
    const video = (await upload(room, clip, { name: "clip.mp4" }, "p1")).json.file;
    const played = await call("GET", `/rooms/${room}/files/${video.id}`, { owner: "p1" });
    expect(played.body.equals(clip)).toBe(true);
    expect(played.headers).toMatchObject({ ...safe, "content-type": "video/mp4", "content-disposition": expect.stringMatching(/^attachment;/) });
    expect((await call("GET", `/rooms/${room}/files/${video.id}/preview`)).status).toBe(404);
  });
});

describe("room file limits", () => {
  it("cut pictures past 100 MB and files past 1 GB while streaming, keeping nothing", async () => {
    const room = createRoom("Team").id;
    const big = png(1024 * 1024);
    const picture = await upload(room, [big, ...Array.from({ length: 100 }, () => big)]);
    expect(picture).toMatchObject({ status: 413, json: { error: "pictures can be up to 100 MB" } });
    const line = Buffer.alloc(1024 * 1024, "a");
    expect(await call("POST", `/rooms/${room}/files?uploadId=${newUploadId()}`, { body: line, headers: { "content-length": String(1024 ** 3 + 1) } }).catch(() => null)).toMatchObject({ status: 413, json: { error: "files can be up to 1 GB" } });
    expect(rows(room)).toEqual([]);
    expect(readdirSync(roomDir(room))).toEqual([]);
  });

  it("refuse a room past its disk cap with a plain error", async () => {
    const room = createRoom("Team").id;
    expect((await upload(room, Buffer.from("first"))).status).toBe(200);
    exec("INSERT INTO room_files (room_id, id, owner, name, type, bytes, sha256, at) VALUES (?, ?, 'host', 'big', 'text/plain', ?, '', ?)", room, "B".repeat(24), ROOM_DISK_BYTES - 100, Date.now());
    expect(await upload(room, [Buffer.alloc(80, "a"), Buffer.alloc(80, "a")])).toMatchObject({ status: 507, json: { error: "this room is out of space for files" } });
    expect(await upload(room, Buffer.alloc(200, "a"))).toMatchObject({ status: 507 });
    expect(await upload(createRoom("Other").id, Buffer.alloc(200, "a"))).toMatchObject({ status: 200 });
  });

  it("allow attaching more than 50 files to a single message", async () => {
    const room = createRoom("Team").id;
    const ids: string[] = [];
    for (let i = 0; i < 55; i++) ids.push((await upload(room, Buffer.from(`note ${i}`), {}, "p1")).json.file.id);
    expect(fileIdsOf(ids)).toEqual(ids);
    expect(ownRoomFiles(room, "p1", ids)).toHaveLength(55);
  });

  it("allow several full messages of uploads per person per 10 minutes", async () => {
    const room = createRoom("Team").id;
    const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now());
    try {
      for (let i = 0; i < 200; i++) expect((await upload(room, Buffer.from(`note ${i}`), {}, "p1")).status).toBe(200);
      expect(await upload(room, Buffer.from("one more"), {}, "p1")).toMatchObject({ status: 429, json: { error: "too many files at once, try again in a few minutes" } });
      expect((await upload(room, Buffer.from("someone else"), {}, "p2")).status).toBe(200);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("room file durability", () => {
  it("releases room files if the sender disconnects during folder creation", async () => {
    const room = createRoom("Team").id;
    const stream = new Readable();
    const saved = saveRoomStream(stream, 5, room, { owner: "host", name: "notes.txt", uploadId: newUploadId() });
    stream.destroy();
    await expect(saved).rejects.toMatchObject({ status: 400 });
    expect(roomFilesBusy()).toBe(false);
  });

  it("is on disk with its row before the upload answers, and a retried uploadId adds nothing", async () => {
    const room = createRoom("Team").id;
    const bytes = png(4096);
    const first = await upload(room, bytes, { uploadId: "upload-0000000001" });
    expect(readFileSync(join(roomDir(room), first.json.file.id)).equals(bytes)).toBe(true);
    expect(rows(room)).toEqual([{ id: first.json.file.id, owner: "host", upload_id: "upload-0000000001" }]);
    const again = await upload(room, bytes, { uploadId: "upload-0000000001" });
    expect(again.json.file).toEqual(first.json.file);
    expect(await upload(room, png(4096), { uploadId: "upload-0000000001" })).toMatchObject({ status: 409, json: { error: "uploadId was used for another file" } });
    expect(await upload(room, bytes, { uploadId: "short" })).toMatchObject({ status: 400, json: { error: "bad uploadId" } });
    expect(readdirSync(roomDir(room))).toEqual([first.json.file.id]);
  });

  it("streams to disk as it arrives, and an upload cut halfway leaves no row and no file", async () => {
    const room = createRoom("Team").id;
    const req = request({ host: "127.0.0.1", port, method: "POST", path: `/rooms/${room}/files?uploadId=${newUploadId()}`, headers: { "content-length": String(8 * 1024 * 1024) }, agent: false });
    req.on("error", () => {});
    req.write(png(1024 * 1024));
    const deadline = Date.now() + 4_000;
    const temp = () => (existsSync(roomDir(room)) ? readdirSync(roomDir(room)).filter((name) => name.endsWith(".tmp")) : []);
    while (!(temp().length && statSync(join(roomDir(room), temp()[0]!)).size > 0)) {
      if (Date.now() > deadline) throw new Error("nothing on disk");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    req.destroy();
    while (temp().length) {
      if (Date.now() > deadline) throw new Error("temp file kept");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(rows(room)).toEqual([]);
    expect(readdirSync(roomDir(room))).toEqual([]);
  });

  it("sweeps half-written files, blobs without a row and day-old unsent uploads on start", async () => {
    const room = createRoom("Team").id;
    const sent = (await upload(room, Buffer.from("sent"))).json.file;
    const oldSent = (await upload(room, Buffer.from("old but sent"))).json.file;
    const fresh = (await upload(room, Buffer.from("not sent yet"))).json.file;
    const stale = (await upload(room, Buffer.from("never sent"))).json.file;
    appendRoomEntry(room, { author: { kind: "host", id: "host", name: "Edward" }, text: "", files: [sent, oldSent] });
    const old = Date.now() - 2 * 24 * 60 * 60_000;
    exec("UPDATE room_files SET at = ? WHERE id IN (?, ?)", old, stale.id, oldSent.id);
    writeFileSync(join(roomDir(room), `.${"x".repeat(24)}.tmp`), "half");
    writeFileSync(join(roomDir(room), "Z".repeat(24)), "no row");
    sweepRoomFiles();
    expect(readdirSync(roomDir(room)).sort()).toEqual([sent.id, oldSent.id, fresh.id].sort());
    expect(rows(room).map((row) => (row as { id: string }).id).sort()).toEqual([sent.id, oldSent.id, fresh.id].sort());
    expect(recentRoomEntries(room, 1)[0]!.files).toEqual([sent, oldSent]);
  });
});

describe("room file isolation", () => {
  it("never opens another room's id, a bad id, or anything through the attachment routes", async () => {
    const a = createRoom("A").id;
    const b = createRoom("B").id;
    const file = (await upload(a, png(100))).json.file;
    expect((await call("GET", `/rooms/${b}/files/${file.id}`)).status).toBe(404);
    expect((await call("GET", `/rooms/${a}/files/${"A".repeat(24)}`)).status).toBe(404);
    expect((await call("GET", `/rooms/${a}/files/..%2F..%2Frooms.db`)).status).toBe(404);
    expect(readAttachment(file.id)).toBeNull();
    expect(attachmentExists(file.id)).toBe(false);
    expect(join(DATA_DIR, "room-files").startsWith(ATTACHMENTS_DIR)).toBe(false);
  });

  it("puts no host path in any reply", async () => {
    const room = createRoom("Team").id;
    await upload(room, png(100), { name: `${DATA_DIR}\\secret\\cat.png` });
    await upload(room, Buffer.concat([Buffer.from("MZ"), randomBytes(100)]));
    await upload(room, Buffer.alloc(0));
    await call("GET", `/rooms/${room}/files/${"A".repeat(24)}`);
    removeTestData(roomDir(room));
    writeFileSync(roomDir(room), "a file where the folder goes");
    await upload(room, png(100));
    expect(replies.map((reply) => reply.status)).toEqual([200, 200, 400, 404, 500]);
    expect(replies[0]!.json.file.name).toBe("cat.png");
    const all = JSON.stringify(replies.map((reply) => [reply.headers, reply.body.toString("utf8")]));
    for (const path of [DATA_DIR, testHome(), DATA_DIR.replaceAll("\\", "\\\\"), "room-files", ".tmp"]) expect(all).not.toContain(path);
  });
});

describe("room file edges", () => {
  it("keeps a picked folder's own files through a boot sweep", async () => {
    const room = createRoom("Team").id;
    const file = (await upload(room, Buffer.from("kept"))).json.file;
    const pick = join(DATA_DIR, "Documents");
    mkdirSync(join(pick, "Photos"), { recursive: true });
    writeFileSync(join(pick, "notes.txt"), "mine");
    writeFileSync(join(pick, "Photos", "trip.jpg"), "mine");
    await moveRoomFiles(pick);
    mkdirSync(join(roomFilesRoot(), "Scans"));
    writeFileSync(join(roomFilesRoot(), "Scans", "receipt.pdf"), "mine");
    sweepRoomFiles();
    expect(readFileSync(join(pick, "notes.txt"), "utf8")).toBe("mine");
    expect(readFileSync(join(pick, "Photos", "trip.jpg"), "utf8")).toBe("mine");
    expect(readFileSync(join(roomFilesRoot(), "Scans", "receipt.pdf"), "utf8")).toBe("mine");
    expect((await call("GET", `/rooms/${room}/files/${file.id}`)).status).toBe(200);
  });

  it("keeps the current picture and sweeps a replaced day-old picture", async () => {
    const room = createRoom("Team").id;
    const old = (await upload(room, png(64))).json.file;
    const current = (await upload(room, png(64))).json.file;
    exec("UPDATE room_files SET at = ?", Date.now() - 25 * 60 * 60_000);
    (sweepRoomFiles as (...args: unknown[]) => void)([{ hosted: { roomId: room }, picture: current.id }]);
    expect((await call("GET", `/rooms/${room}/files/${current.id}/preview`)).status).toBe(200);
    expect((await call("GET", `/rooms/${room}/files/${old.id}/preview`)).status).toBe(404);
  });

  it("hold a room's cap when uploads race for the last space", async () => {
    const room = createRoom("Team").id;
    expect((await upload(room, Buffer.from("first"))).status).toBe(200);
    exec("INSERT INTO room_files (room_id, id, owner, name, type, bytes, sha256, at) VALUES (?, ?, 'host', 'big', 'text/plain', ?, '', ?)", room, "B".repeat(24), ROOM_DISK_BYTES - 1_005, Date.now());
    const results = await Promise.all([1, 2, 3].map(() => upload(room, [Buffer.alloc(300, "a"), Buffer.alloc(300, "b")])));
    expect(results.filter((result) => result.status === 200).length).toBeLessThanOrEqual(1);
    const total = new DatabaseSync(join(DATA_DIR, "rooms.db"));
    try {
      expect((total.prepare("SELECT SUM(bytes) AS bytes FROM room_files WHERE room_id = ?").get(room) as { bytes: number }).bytes).toBeLessThanOrEqual(ROOM_DISK_BYTES);
    } finally {
      total.close();
    }
  });

  it("cut a long name on a whole character, so the file still downloads", async () => {
    const room = createRoom("Team").id;
    const file = (await upload(room, png(100), { name: `${"a".repeat(199)}😀.png` })).json.file;
    expect(file.name).toBe("a".repeat(199));
    expect((await call("GET", `/rooms/${room}/files/${file.id}`)).status).toBe(200);
  });

  it("close the blob when a download is cut short", async () => {
    const room = createRoom("Team").id;
    const file = (await upload(room, Array.from({ length: 8 }, () => Buffer.alloc(1024 * 1024, "a")))).json.file;
    const destroy = vi.spyOn(ReadStream.prototype, "destroy");
    await new Promise<void>((resolve) => {
      const req = request({ host: "127.0.0.1", port, path: `/rooms/${room}/files/${file.id}`, agent: false }, (res) => {
        res.once("data", () => {
          req.destroy();
          resolve();
        });
      });
      req.end();
    });
    const deadline = Date.now() + 2_000;
    while (!destroy.mock.calls.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(destroy).toHaveBeenCalled();
    destroy.mockRestore();
  });
});

describe("room file writes, quota and retries", () => {
  it("keep every byte when the disk takes a write short", async () => {
    const room = createRoom("Team").id;
    const bytes = png(2048);
    disk.shortWrites = true;
    try {
      const file = (await upload(room, bytes)).json.file;
      expect(readFileSync(join(roomDir(room), file.id)).equals(bytes)).toBe(true);
      expect(sha((await call("GET", `/rooms/${room}/files/${file.id}`)).body)).toBe(sha(bytes));
    } finally {
      disk.shortWrites = false;
    }
  });

  it("let exactly one of two racing uploads take room for one", async () => {
    const room = createRoom("Team").id;
    expect((await upload(room, Buffer.from("first"))).status).toBe(200);
    exec("INSERT INTO room_files (room_id, id, owner, name, type, bytes, sha256, at) VALUES (?, ?, 'host', 'big', 'text/plain', ?, '', ?)", room, "D".repeat(24), ROOM_DISK_BYTES - 1_005, Date.now());
    const results = await Promise.all([1, 2].map(() => upload(room, [Buffer.alloc(300, "a"), Buffer.alloc(300, "b")])));
    expect(results.map((result) => result.status).sort()).toEqual([200, 507]);
    expect(results.find((result) => result.status === 507)!.json).toEqual({ error: "this room is out of space for files" });
    const total = new DatabaseSync(join(DATA_DIR, "rooms.db"));
    try {
      expect((total.prepare("SELECT SUM(bytes) AS bytes FROM room_files WHERE room_id = ?").get(room) as { bytes: number }).bytes).toBeLessThanOrEqual(ROOM_DISK_BYTES);
    } finally {
      total.close();
    }
  });

  it("turn down an upload with no uploadId", async () => {
    const room = createRoom("Team").id;
    expect(await call("POST", `/rooms/${room}/files?name=a.txt`, { body: Buffer.from("hello") })).toMatchObject({ status: 400, json: { error: "bad uploadId" } });
    expect(existsSync(roomDir(room))).toBe(false);
  });

  it("read the rest of a body refused before it arrived, so the refusal isn't lost to a reset", async () => {
    const room = createRoom("Team").id;
    const chunk = Buffer.alloc(1024 * 1024, "a");
    const served = new Promise<boolean>((resolve) => server.once("request", (req: IncomingMessage) => req.socket.once("close", () => resolve(req.readableEnded))));
    const result = await new Promise<{ status: number; json: unknown; error: unknown }>((resolve) => {
      const parts: Buffer[] = [];
      let status = 0;
      let error: unknown = null;
      const req = request({ host: "127.0.0.1", port, method: "POST", path: `/rooms/${room}/files?uploadId=short`, headers: { "content-length": String(32 * chunk.length) }, agent: false }, (res) => {
        status = res.statusCode ?? 0;
        for (let i = 1; i < 32; i++) req.write(chunk);
        req.end(() => res.on("data", (part: Buffer) => parts.push(part)));
      });
      req.on("error", (cause) => (error = cause));
      req.on("close", () => resolve({ status, json: parts.length ? JSON.parse(Buffer.concat(parts).toString("utf8")) : null, error }));
      req.write(chunk);
    });
    expect(result).toEqual({ status: 400, json: { error: "bad uploadId" }, error: null });
    expect(await served).toBe(true);
  });

  it("fail the upload before its row when the folder won't sync, but not where folders can't sync", async () => {
    const room = createRoom("Team").id;
    disk.failSync = { path: roomDir(room), code: "EIO" };
    try {
      expect(await upload(room, Buffer.from("hello"))).toMatchObject({ status: 500, json: { error: "couldn't save the file" } });
      expect(rows(room)).toEqual([]);
      expect(readdirSync(roomDir(room))).toEqual([]);
      disk.failSync = { path: roomDir(room), code: "EPERM" };
      expect((await upload(room, Buffer.from("hello"))).status).toBe(200);
    } finally {
      disk.failSync = null;
    }
  });
});
