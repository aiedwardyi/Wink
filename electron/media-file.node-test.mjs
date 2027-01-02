import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, realpath, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { fileGone, localMediaFile, registerMediaImageIpc, registerRoomThumbs } from "./media-file.mjs";

test("the room grid gets a centered square from the desktop, never the original", async () => {
  const sent = [];
  let receive;
  const proc = { pid: 1, on: (_, listen) => { receive = listen; }, postMessage: (message) => sent.push(message) };
  const png = Buffer.from("small");
  const image = {
    getSize: () => ({ width: 800, height: 500 }),
    crop(rect) { assert.deepEqual(rect, { x: 150, y: 0, width: 500, height: 500 }); return this; },
    resize(size) { assert.deepEqual(size, { width: 320, height: 320 }); return { toPNG: () => png }; },
  };
  registerRoomThumbs(proc, { createFromBuffer: () => image });
  const path = new URL("../public/app-icon-512.png", import.meta.url);
  await receive({ type: "room-thumb", id: 1, size: 320, path });
  await receive({ type: "room-thumb", id: 2, size: 320, path: new URL("missing", path) });
  assert.deepEqual(sent, [{ type: "room-thumb", id: 1, png }, { type: "room-thumb", id: 2, png: undefined }]);
});

test("resolves existing pictures, attachments and hosted room files", async () => {
  const dataDir = await realpath(await mkdtemp(path.join(tmpdir(), "wink-media-file-")));
  const id = "aB0_-cD1".repeat(3);
  const picture = path.join(dataDir, "chart.png");
  const attachment = path.join(dataDir, "attachments", "photo.png");
  const room = path.join(dataDir, "room-files", "r1", id);
  try {
    await mkdir(path.dirname(attachment), { recursive: true });
    await mkdir(path.dirname(room), { recursive: true });
    await Promise.all([picture, attachment, room].map((file) => writeFile(file, "png")));
    const options = { dataDir };
    assert.equal(await localMediaFile({ path: picture }, options), picture);
    assert.equal(await localMediaFile({ src: "/api/attachments/photo.png" }, options), attachment);
    assert.equal(await localMediaFile({ src: `/api/rooms/r1/files/${id}/preview` }, options), room);
    assert.equal(await localMediaFile({ path: path.join(dataDir, "gone.png") }, options), null);
    assert.equal(await localMediaFile({ path: dataDir }, options), null);
    for (const src of ["/api/attachments/..%2Fchart.png", "/api/attachments/..%5Cchart.png", "/api/attachments/%ZZ", "https://other.test/api/attachments/photo.png", `/api/joined-rooms/r1/files/${id}`]) {
      assert.equal(await localMediaFile({ src }, options), null);
    }
    const moved = path.join(dataDir, "moved");
    await mkdir(path.join(moved, "r1"), { recursive: true });
    await writeFile(path.join(moved, "r1", id), "png");
    await writeFile(path.join(dataDir, "room-files-folder.json"), JSON.stringify({ path: moved }));
    assert.equal(await localMediaFile({ src: `/api/rooms/r1/files/${id}` }, options), path.join(moved, "r1", id));
    await writeFile(path.join(dataDir, "room-files-folder.json"), "broken");
    assert.equal(await localMediaFile({ src: `/api/rooms/r1/files/${id}` }, options), null);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("only a path that is not there any more on a disk of this PC is gone", async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "wink-file-gone-")));
  try {
    await writeFile(path.join(dir, "a.txt"), "a");
    assert.equal(await fileGone(dir), false);
    assert.equal(await fileGone(path.join(dir, "a.txt")), false);
    assert.equal(await fileGone(path.join(dir, "b.txt")), true);
    assert.equal(await fileGone(path.join(dir, "a.txt", "b.txt")), true);
  } finally { await rm(dir, { recursive: true, force: true }); }
  const fails = (code) => ({ lstat: async () => { throw Object.assign(new Error(code), { code }); } });
  for (const code of ["EPERM", "EACCES", "EBUSY"]) assert.equal(await fileGone("C:\\a", { platform: "win32", fsp: fails(code) }), false);
  assert.equal(await fileGone("\\\\server\\share\\a.pdf", { platform: "win32", fsp: fails("ENOENT") }), false);
  assert.equal(await fileGone("/Users/a/notes:12", { platform: "darwin", fsp: { lstat: async (file) => assert.equal(file, "/Users/a/notes:12") } }), false);
});

test("a background check asks the file directly on a second disk", async () => {
  const asked = [];
  const fsp = { lstat: async (file) => { asked.push(file); throw Object.assign(new Error("gone"), { code: "ENOENT" }); } };
  for (const [platform, file] of [["win32", "D:\\a.pdf"], ["darwin", "/Volumes/LocalSSD/a.pdf"]]) {
    assert.equal(await fileGone(file, { platform, fsp }), true);
  }
  assert.deepEqual(asked, ["D:\\a.pdf", "/Volumes/LocalSSD/a.pdf"]);
});

for (const [platform, drive, local] of [["win32", "Z:\\", "C:\\photo.png"], ["darwin", "/Volumes/Slow/", "/Users/a/photo.png"]]) {
  test("ten checks on a sleeping drive leave room for a local picture on " + platform, { skip: !path.isAbsolute(local) }, async () => {
    const disk = Promise.withResolvers();
    const started = Promise.withResolvers();
    const files = Array.from({ length: 10 }, (_, i) => (i % 2 && platform === "win32" ? drive.toLowerCase() : drive) + i + ".txt");
    const asked = [];
    let active = 0;
    let localChecked = false;
    const fsp = {
      lstat: async (file) => {
        if (file === local) { localChecked = true; return; }
        asked.push(file);
        active++;
        started.resolve();
        await disk.promise;
        active--;
        if (file === files[1]) throw Object.assign(new Error("gone"), { code: "ENOENT" });
      },
      realpath: async (file) => {
        if (active >= 4) throw new Error("all disk workers busy");
        return file;
      },
      stat: async () => ({ isDirectory: () => false, isFile: () => true }),
    };
    const checks = files.map((file) => fileGone(file, { platform, fsp }));
    await started.promise;
    const other = fileGone(local, { platform, fsp });
    const picture = await localMediaFile({ path: local }, { fsp, platform });
    const before = { active, picture, localChecked };
    disk.resolve();
    assert.equal(await other, false);
    assert.deepEqual(await Promise.all(checks), files.map((_, i) => i === 1));
    assert.deepEqual(asked, files);
    assert.deepEqual(before, { active: 1, picture: local, localChecked: true });
  });
}

test("image IPC bypasses renderer CORS, keeps names and guards callers and credentials", async () => {
  const handlers = new Map();
  const calls = [];
  const writes = [];
  const dialogs = [];
  const sender = {};
  const origin = "http://127.0.0.1:8973";
  const downloads = tmpdir();
  registerMediaImageIpc({ handle: (name, run) => handlers.set(name, run) }, {
    trusted: (event) => event === sender,
    optionsFor: () => ({
      origin, token: "local-only",
      fetchImpl: async (src, init) => { calls.push({ src, init }); return { ok: true, headers: new Headers({ "content-type": "image/png" }), arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer }; },
      downloads,
      dialog: { showSaveDialog: async (_window, options) => { dialogs.push(options); return { canceled: false, filePath: path.join(downloads, "saved.png") }; } },
      fsp: { writeFile: async (...args) => writes.push(args) },
    }),
  });
  const read = handlers.get("desktop:read-media-image");
  const save = handlers.get("desktop:save-media-image");
  await assert.rejects(read({}, "https://images.example.test/a.png"), /Untrusted/);
  await assert.rejects(save({}, "https://images.example.test/a.png", "a.png"), /Untrusted/);
  await assert.rejects(read(sender, "file:///secret.png"), /invalid/);
  assert.equal(calls.length, 0);
  assert.deepEqual(await read(sender, "/api/attachments/a.png"), { bytes: new Uint8Array([1, 2, 3]), type: "image/png" });
  assert.equal(calls[0].src, `${origin}/api/attachments/a.png`);
  assert.equal(calls[0].init.headers.Authorization, "Bearer local-only");
  await read(sender, "https://images.example.test/a.png");
  assert.equal(calls[1].init?.headers?.Authorization, undefined);
  assert.equal(await save(sender, "https://images.example.test/opaque-id", "photo.png"), true);
  assert.equal(dialogs[0].defaultPath, path.join(downloads, "photo.png"));
  assert.deepEqual(writes[0][1], new Uint8Array([1, 2, 3]));
});

test("decodes VP9 in software from before the app is ready", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const switchAt = main.indexOf('app.commandLine.appendSwitch("disable_accelerated_vp9_decode")');
  assert.ok(switchAt > -1, "a full-range VP9 clip fails the hardware decoder and never plays");
  assert.ok(switchAt < main.indexOf("app.whenReady()"));
});
