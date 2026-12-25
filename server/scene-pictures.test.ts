import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTempDirs } from "./testing/cleanup.ts";
import { removeTestData, testHome } from "./testing/test-home.ts";

const RED = Buffer.from("RIFF\x10\0\0\0WEBPred picture!", "latin1");
const RED_JPG = Buffer.from("\xff\xd8red picture\xff\xd9", "latin1");
const BUILT = Buffer.from("the built picture");
const WIDE = "/assets/night-rain-street-wide-AAAA1111.webp";
const YEAR = "private, max-age=31536000, immutable";
const dataDir = join(testHome(), ".orbit");
const folder = join(dataDir, "scene-pictures");
const temps = createTempDirs();
const servers: Array<{ close: () => void }> = [];
let ui: string;

beforeEach(() => {
  ui = temps.make(join(tmpdir(), "orbit-pictures-ui-"));
  mkdirSync(join(ui, "assets"));
  for (const path of [WIDE, "/assets/night-rain-B-_b1111.jpg", "/assets/other-AAAA1111.webp", "/assets/index-AAAA1111.js", "/app-icon.png"]) writeFileSync(join(ui, path), BUILT);
});
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  removeTestData(dataDir);
});
afterAll(() => temps.remove());

function pictures(files: Record<string, Buffer>) {
  mkdirSync(folder, { recursive: true });
  for (const [name, data] of Object.entries(files)) writeFileSync(join(folder, name), data);
}

/** The early start page of a fresh start; the app's own server sends its files through the same sender. */
async function start() {
  vi.resetModules();
  const { serveEarlyRequest } = await import("./early-listen.ts");
  const server = createServer((req, res) => void serveEarlyRequest(req, res, { staticDir: ui }));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // SAFETY: a server that listens on a TCP port has an AddressInfo.
  const { port } = server.address() as AddressInfo;
  return async (path: string, headers: Record<string, string> = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
    return { status: res.status, cache: res.headers.get("cache-control"), etag: res.headers.get("etag") ?? "", body: Buffer.from(await res.arrayBuffer()) };
  };
}

describe("a PC's own scene pictures", () => {
  it("go out in place of the built ones, asked for again at every open", async () => {
    pictures({ "night-rain-street-wide.webp": RED, "night-rain.jpg": RED_JPG });
    const get = await start();
    const own = await get(WIDE);
    expect([own.status, own.cache, own.body.equals(RED)]).toEqual([200, "no-cache", true]);
    expect((await get("/assets/night-rain-B-_b1111.jpg")).body.equals(RED_JPG)).toBe(true);
    const again = await get(WIDE, { "if-none-match": own.etag });
    expect([again.status, again.cache, again.body.length]).toEqual([304, "no-cache", 0]);

    rmSync(join(folder, "night-rain-street-wide.webp"));
    const back = await get(WIDE, { "if-none-match": own.etag });
    expect([back.status, back.cache, back.body.equals(BUILT)]).toEqual([200, "no-cache", true]);
    const same = await get(WIDE, { "if-none-match": back.etag });
    expect([same.status, same.body.length]).toEqual([304, 0]);
    pictures({ "night-rain-street-wide.webp": RED });
    expect((await get(WIDE, { "if-none-match": back.etag })).body.equals(RED)).toBe(true);
  });

  it("replace nothing but built pictures of the same name and kind", async () => {
    pictures({ "night-rain-street-wide.png": RED, "index.js": RED, "app-icon.png": RED });
    const get = await start();
    for (const path of [WIDE, "/assets/other-AAAA1111.webp", "/assets/index-AAAA1111.js", "/app-icon.png"]) expect((await get(path)).body.equals(BUILT), path).toBe(true);
  });

  it("show up in a folder made after the start; every other file keeps its year", async () => {
    const get = await start();
    const built = await get(WIDE);
    expect([built.cache, built.body.equals(BUILT)]).toEqual(["no-cache", true]);
    pictures({});
    expect((await get(WIDE, { "if-none-match": built.etag })).status).toBe(304);
    pictures({ "night-rain-street-wide.webp": RED });
    expect((await get(WIDE, { "if-none-match": built.etag })).body.equals(RED)).toBe(true);
    for (const path of ["/assets/other-AAAA1111.webp", "/assets/index-AAAA1111.js"]) expect((await get(path)).cache, path).toBe(YEAR);
  });

  it("stay out while a file is broken or still being written", async () => {
    const get = await start();
    const JPG = "/assets/night-rain-B-_b1111.jpg";
    for (let length = 0; length < RED.length; length++) {
      pictures({ "night-rain-street-wide.webp": RED.subarray(0, length), "night-rain.jpg": RED_JPG.subarray(0, Math.min(length, RED_JPG.length - 1)) });
      expect((await get(WIDE)).body.equals(BUILT), `${length} bytes`).toBe(true);
      expect((await get(JPG)).body.equals(BUILT), `${length} bytes`).toBe(true);
    }
    pictures({ "night-rain-street-wide.webp": RED_JPG, "night-rain.jpg": RED });
    expect((await get(WIDE)).body.equals(BUILT)).toBe(true);
    expect((await get(JPG)).body.equals(BUILT)).toBe(true);
    pictures({ "night-rain-street-wide.webp": RED, "night-rain.jpg": RED_JPG });
    expect((await get(WIDE)).body.equals(RED)).toBe(true);
    expect((await get(JPG)).body.equals(RED_JPG)).toBe(true);
  });

  it("never come from outside the folder through a link", async () => {
    const outside = temps.make(join(tmpdir(), "orbit-pictures-outside-"));
    writeFileSync(join(outside, "night-rain-street-wide.webp"), RED);
    mkdirSync(dataDir, { recursive: true });
    symlinkSync(outside, folder, "junction");
    expect((await (await start())(WIDE)).body.equals(BUILT)).toBe(true);
  });

  it("stay out when a file is over 3 MB or no file at all", async () => {
    pictures({ "night-rain-street-wide.webp": Buffer.concat([RED, Buffer.alloc(3 * 1024 * 1024)]) });
    mkdirSync(join(folder, "night-rain.jpg"));
    const get = await start();
    expect((await get(WIDE)).body.equals(BUILT)).toBe(true);
    expect((await get("/assets/night-rain-B-_b1111.jpg")).body.equals(BUILT)).toBe(true);
    pictures({ "night-rain-street-wide.webp": Buffer.concat([RED, Buffer.alloc(3 * 1024 * 1024 - RED.length)]) });
    expect((await get(WIDE)).body.length).toBe(3 * 1024 * 1024);
  });
});
