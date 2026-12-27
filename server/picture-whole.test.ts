import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PICTURES_DIR, publishThreadPictures, publishUnsyncedPictures, pullSyncedPicture } from "./picture-sync.ts";

// what a kill at the moment of the write would leave behind
const writing = vi.hoisted((): { look?: () => void } => {
  // the test setup already loaded the writer with the real file system
  vi.resetModules();
  return {};
});
vi.mock("node:fs", async (load) => {
  const real = await load<typeof import("node:fs")>();
  return { ...real, writeFileSync: (...args: Parameters<typeof real.writeFileSync>) => { writing.look?.(); return real.writeFileSync(...args); } };
});

const roots: string[] = [];
afterEach(() => {
  delete writing.look;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function pc() {
  const root = mkdtempSync(join(tmpdir(), "pic-whole-"));
  roots.push(root);
  const [folder, attachments] = [join(root, "folder"), join(root, "data", "attachments")];
  mkdirSync(join(folder, PICTURES_DIR), { recursive: true });
  mkdirSync(attachments, { recursive: true });
  return { folder, dataDir: join(root, "data"), attachments, shared: join(folder, PICTURES_DIR) };
}

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
// its preview ends before the picture itself does
const PREVIEW = Buffer.from([0xff, 0xe1, 0, 8, 0xff, 0xd8, 0xff, 0xda, 0xff, 0xd9]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8]), PREVIEW, Buffer.from([0xff, 0xda, 0, 2]), Buffer.alloc(200, 7), Buffer.from([0xff, 0xd9]), Buffer.from("camera extras")]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([28, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.from([16, 0, 0, 0]), Buffer.alloc(16, 7)]);
const row = (image: string) => ({ id: "m1", image, at: Date.now() });

describe("a picture is whole or not there", () => {
  it("shows neither PC a file that is still being written", () => {
    const { folder, dataDir, attachments, shared } = pc();
    writeFileSync(join(attachments, "out.png"), PNG);
    writeFileSync(join(shared, "in.png"), PNG);
    const seen: boolean[] = [];
    const short = (path: string) => existsSync(path) && readFileSync(path).length < PNG.length;
    writing.look = () => seen.push(short(join(shared, "out.png")) || short(join(attachments, "in.png")));
    publishThreadPictures({ folder, dataDir, threadId: "t1", messages: [row("out.png")] });
    rmSync(join(shared, "out.png"));
    pullSyncedPicture(folder, attachments, "in.png");
    expect(seen.length).toBeGreaterThan(1);
    expect(seen).not.toContain(true);
    expect([...readdirSync(shared), ...readdirSync(attachments)].filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("replaces a short file in the folder by the whole one, and counts it as this PC's", () => {
    const { folder, dataDir, attachments, shared } = pc();
    writeFileSync(join(attachments, "cut.png"), PNG);
    writeFileSync(join(shared, "cut.png"), PNG.subarray(0, 30));
    publishThreadPictures({ folder, dataDir, threadId: "t1", messages: [row("cut.png")] });
    expect(readFileSync(join(shared, "cut.png")).equals(PNG)).toBe(true);
    expect(readFileSync(join(dataDir, "picture-sync.json"), "utf8")).toContain(":cut.png");
  });

  it("replaces a short file whose chat an older version already went through", () => {
    const { folder, dataDir, attachments, shared } = pc();
    const input = { folder, dataDir, threadIds: ["t1"], messagesFor: () => [], rowFor: () => undefined, sentFiles: async () => [], syncs: () => true };
    writeFileSync(join(attachments, "cut.png"), PNG);
    writeFileSync(join(shared, "cut.png"), PNG.subarray(0, 30));
    writeFileSync(join(shared, "theirs.png"), PNG.subarray(0, 30));
    publishUnsyncedPictures(input);
    expect(readFileSync(join(shared, "cut.png")).equals(PNG)).toBe(true);
    expect(readFileSync(join(shared, "theirs.png"))).toHaveLength(30);
  });

  it("never replaces a whole file in the folder by a short one", () => {
    const { folder, dataDir, attachments, shared } = pc();
    writeFileSync(join(attachments, "cut.png"), PNG.subarray(0, 30));
    writeFileSync(join(shared, "cut.png"), PNG);
    publishThreadPictures({ folder, dataDir, threadId: "t1", messages: [row("cut.png")] });
    expect(readFileSync(join(shared, "cut.png")).equals(PNG)).toBe(true);
  });

  it.each([["png", PNG, 60], ["jpg", JPEG, 100], ["webp", WEBP, 30]] as const)("waits for the whole %s, and puts it over a short one it had", (ext, bytes, cut) => {
    const { folder, attachments, shared } = pc();
    const name = `late.${ext}`;
    writeFileSync(join(shared, name), bytes.subarray(0, cut));
    expect(pullSyncedPicture(folder, attachments, name)).toBe(false);
    expect(existsSync(join(attachments, name))).toBe(false);
    writeFileSync(join(attachments, name), bytes.subarray(0, cut));
    writeFileSync(join(shared, name), bytes);
    expect(pullSyncedPicture(folder, attachments, name)).toBe(true);
    expect(readFileSync(join(attachments, name)).equals(bytes)).toBe(true);
  });
});
