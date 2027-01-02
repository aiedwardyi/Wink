import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PICTURE_MAX_BYTES, publishUnsyncedPictures, pullSyncedPicture } from "./picture-sync.ts";
import { captureReplyPictures } from "./reply-pictures.ts";
import { removeTestData, testHome } from "./testing/test-home.ts";
import { pullThread, uploadThread, type LocalThread, type ThreadSyncHost } from "./thread-sync.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB9sAAAAASUVORK5CYII=", "base64");
let root: string;
let workspace: string;
let attachmentsDir: string;
let folder: string;

beforeEach(() => {
  root = mkdtempSync(join(testHome(), "reply-pictures-"));
  workspace = join(root, "workspace");
  attachmentsDir = join(root, "attachments");
  folder = join(root, "mirror");
  for (const dir of [workspace, attachmentsDir, folder]) mkdirSync(dir);
});

afterEach(() => removeTestData(root));

const reply = (text: string) => ({ role: "bot", kind: "text", text } as const);
const capture = (text: string) => captureReplyPictures(reply(text), { baseDir: workspace, roots: [workspace], attachmentsDir });

describe("saved bot reply pictures", () => {
  it("captures visible Markdown references and direct cache children by real image format", () => {
    writeFileSync(join(workspace, "report image.dat"), png);
    writeFileSync(join(attachmentsDir, "original.png"), png);
    const markdown = [
      "[result][picture]",
      "[cached](../attachments/original.png)",
      `![cache path](<${join(attachmentsDir, "original.png")}>)`,
      "![already saved](/api/attachments/original.png)",
      "",
      "[picture]: <report image.dat>",
    ].join("\n");
    const mapped = capture(markdown)!;
    const saved = mapped["report%20image.dat"]!;
    expect(saved).toMatch(/^[a-f0-9]{40}\.png$/);
    expect(Object.values(mapped)).toEqual([saved, saved, "original.png"]);
    expect(readFileSync(join(attachmentsDir, saved))).toEqual(png);
  });

  it("skips hidden replies, fenced examples, non-images, oversized files and paths outside the roots", () => {
    writeFileSync(join(workspace, "in.png"), png);
    writeFileSync(join(workspace, "fake.png"), "text");
    writeFileSync(join(workspace, "large.png"), Buffer.concat([png, Buffer.alloc(PICTURE_MAX_BYTES)]));
    writeFileSync(join(root, "outside.png"), png);
    mkdirSync(join(attachmentsDir, "nested"));
    writeFileSync(join(attachmentsDir, "nested", "image.png"), png);
    const config = { baseDir: workspace, roots: [workspace], attachmentsDir };
    for (const hidden of [{ summarized: true }, { roomEcho: { groupId: "room" } }]) {
      expect(captureReplyPictures({ ...reply("[picture](in.png)"), ...hidden }, config)).toBeUndefined();
    }
    expect(capture([
      "[fake](fake.png) [large](large.png) [outside](../outside.png)",
      `[nested](<${join(attachmentsDir, "nested", "image.png")}>)`,
      "[network](file://server/share/image.png)",
      "",
      "```md",
      "[example](in.png)",
      "```",
    ].join("\n"))).toBeUndefined();
  });

  it("publishes a legacy 1:1 reply before its picture and serves the captured revision to the peer", async () => {
    const path = join(workspace, "picture.png");
    writeFileSync(path, png);
    const message = reply("[picture](picture.png)");
    const pictures = capture(message.text)!;
    const now = Date.now();
    const row = { ...message, id: "row", at: now, pictures, parentId: null };
    const local: LocalThread = { title: "Chat", createdAt: now, messages: [row], activeLeafId: row.id };
    const host: ThreadSyncHost = {
      folder, dataDir: root, deviceId: "home", ledger: {}, saveLedger: () => {},
      local: () => local, running: () => false, adopt: () => {}, remove: () => {},
    };
    writeFileSync(path, Buffer.from("GIF89a replacement"));
    expect(uploadThread(host, "bot", "thread")).toBe("written");
    const peerDir = join(root, "peer");
    mkdirSync(peerDir);
    let imported: LocalThread["messages"] | undefined;
    const peer: ThreadSyncHost = {
      ...host, dataDir: peerDir, deviceId: "peer", ledger: {}, local: () => null,
      adopt: (_botId, file) => { imported = file.messages; },
    };
    expect(pullThread(peer, "local-bot", "bot", "thread")).toBe("imported");
    expect(imported?.[0]?.pictures).toEqual(pictures);
    const name = pictures["picture.png"]!;
    expect(existsSync(join(folder, "pictures", name))).toBe(false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const peerAttachments = join(peerDir, "attachments");
    expect(pullSyncedPicture(folder, peerAttachments, name)).toBe(true);
    expect(readFileSync(join(peerAttachments, name))).toEqual(png);
  });

  it("backfills old immutable attachment URLs and leaves old workspace paths alone", () => {
    const name = "old-inline.png";
    writeFileSync(join(attachmentsDir, name), png);
    const path = join(workspace, "old.png");
    writeFileSync(path, png);
    const at = Date.now();
    const rows = [
      { ...reply(`![old](/api/attachments/${name})`), id: "inline", at },
      { ...reply(`[old workspace image](<${path}>)`), id: "workspace", at },
    ];
    publishUnsyncedPictures({
      folder, dataDir: root, threadIds: ["thread"],
      messagesFor: () => rows, rowFor: (_, id) => rows.find((row) => row.id === id), sentFiles: async () => [], syncs: () => true,
    });
    expect(readFileSync(join(folder, "pictures", name))).toEqual(png);
    expect(existsSync(join(folder, "pictures", "old.png"))).toBe(false);
    expect(rows.every((row) => !Object.hasOwn(row, "pictures"))).toBe(true);
  });
});
