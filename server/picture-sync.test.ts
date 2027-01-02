import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { composeMessage, type FileAttachment } from "../src/lib/composer-attachments.ts";
import { dropPendingThreadPictures, hasThreadPictures, pictureArrivals, publishThreadPictures, publishUnsyncedPictures, pruneSyncedPictures, pullSyncedPicture, PICTURE_MAX_BYTES, PICTURE_MAX_AGE_MS, PICTURES_DIR } from "./picture-sync.ts";
import type { Message } from "./store.ts";
import { loadThreadSyncLedger, saveThreadSyncLedger, uploadThread, type LocalThread, type ThreadSyncHost } from "./thread-sync.ts";

const roots: string[] = [];
const BOT = "sync-bot-1";

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function hostFor(dataDir: string, folder: string, threads: Map<string, LocalThread>): ThreadSyncHost {
  const host: ThreadSyncHost = {
    folder,
    dataDir,
    deviceId: "device-a",
    ledger: loadThreadSyncLedger(dataDir),
    saveLedger: () => saveThreadSyncLedger(dataDir, host.ledger),
    local: (threadId) => threads.get(threadId) ?? null,
    running: () => false,
    adopt: (_botId, file) => {
      threads.set(file.task.threadId, {
        title: file.task.title,
        createdAt: file.task.createdAt,
        messages: structuredClone(file.messages),
        activeLeafId: file.activeLeafId,
      });
    },
    remove: (_botId, threadId) => void threads.delete(threadId),
    now: () => 1_700_000_000_500,
  };
  return host;
}

describe("picture sync", () => {
  it("copies a picture once and leaves the thread JSON byte-identical", async () => {
    const folder = temp("pic-sync-");
    const dataDir = temp("pic-a-");
    const attachments = join(dataDir, "attachments");
    mkdirSync(attachments, { recursive: true });
    const shown = "11111111-1111-4111-8111-111111111111.png";
    const attached = "22222222-2222-4222-8222-222222222222.png";
    const shownBytes = Buffer.from("shown-pixels-phone-media");
    const attachedBytes = Buffer.from("attached-pixels-phone-media");
    writeFileSync(join(attachments, shown), shownBytes);
    writeFileSync(join(attachments, attached), attachedBytes);
    const attachedPath = join(attachments, attached);
    const threads = new Map<string, LocalThread>();
    threads.set("t1", {
      title: "Pics",
      createdAt: 1_700_000_000_000,
      activeLeafId: "m2",
      messages: [
        { id: "m1", role: "bot", kind: "screen", image: shown, shown: true, text: "Mockup", at: 1_700_000_000_000, parentId: null },
        { id: "m2", role: "user", kind: "text", text: `see\n\n<attached-image path="${attachedPath}" name="shop.png" />`, at: 1_700_000_000_000, parentId: "m1" },
      ],
    });
    const host = hostFor(dataDir, folder, threads);
    expect(uploadThread(host, BOT, "t1")).toBe("written");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const threadPath = join(folder, "threads", BOT, "t1.json");
    const threadBytes = readFileSync(threadPath);
    expect(threadBytes.includes(shownBytes)).toBe(false);
    expect(threadBytes.includes(attachedBytes)).toBe(false);
    expect(readFileSync(join(folder, PICTURES_DIR, shown)).equals(shownBytes)).toBe(true);
    expect(readFileSync(join(folder, PICTURES_DIR, attached)).equals(attachedBytes)).toBe(true);

    writeFileSync(join(attachments, shown), Buffer.from("rewritten-pixels"));
    const again = threads.get("t1")!;
    publishThreadPictures({ folder, dataDir, threadId: "t1", messages: again.messages, now: 1_700_000_000_500 });
    expect(readFileSync(threadPath).equals(threadBytes)).toBe(true);
    expect(readFileSync(join(folder, PICTURES_DIR, shown)).equals(shownBytes)).toBe(true);
    expect(statSync(join(dataDir, "attachments", shown)).isFile()).toBe(true);
  });

  it("serves a synced picture on a second PC after a local miss", async () => {
    const folder = temp("pic-share-");
    const dataA = temp("pic-pc-a-");
    const attachmentsA = join(dataA, "attachments");
    mkdirSync(attachmentsA, { recursive: true });
    const name = "33333333-3333-4333-8333-333333333333.png";
    const bytes = Buffer.from("cross-pc-pixels");
    writeFileSync(join(attachmentsA, name), bytes);
    const threads = new Map<string, LocalThread>();
    threads.set("t1", {
      title: "Pics",
      createdAt: 1,
      activeLeafId: "m1",
      messages: [{ id: "m1", role: "bot", kind: "screen", image: name, shown: true, at: 1_700_000_000_000, parentId: null }],
    });
    expect(uploadThread(hostFor(dataA, folder, threads), BOT, "t1")).toBe("written");
    await new Promise<void>((resolve) => setImmediate(resolve));

    const dataB = temp("pic-pc-b-");
    const attachmentsB = join(dataB, "attachments");
    expect(pullSyncedPicture(folder, attachmentsB, name)).toBe(true);
    expect(readFileSync(join(attachmentsB, name)).equals(bytes)).toBe(true);
    expect(readFileSync(join(attachmentsA, name)).equals(bytes)).toBe(true);
  });

  it("skips pictures over 10 MB", () => {
    const folder = temp("pic-big-");
    const dataDir = temp("pic-big-a-");
    const attachments = join(dataDir, "attachments");
    mkdirSync(attachments, { recursive: true });
    const name = "44444444-4444-4444-8444-444444444444.png";
    writeFileSync(join(attachments, name), Buffer.alloc(PICTURE_MAX_BYTES + 1, 7));
    publishThreadPictures({
      threadId: "t1",
      folder,
      dataDir,
      now: 1_700_000_000_000,
      messages: [{ image: name, text: "", at: 1_700_000_000_000 }],
    });
    expect(statSync(join(attachments, name)).isFile()).toBe(true);
    let copied = true;
    try {
      statSync(join(folder, PICTURES_DIR, name));
    } catch {
      copied = false;
    }
    expect(copied).toBe(false);
  });

  it("prunes only this PC's pictures older than 30 days", () => {
    const folder = temp("pic-prune-");
    const dataDir = temp("pic-prune-a-");
    const attachments = join(dataDir, "attachments");
    mkdirSync(attachments, { recursive: true });
    const oldName = "55555555-5555-4555-8555-555555555555.png";
    const keptName = "66666666-6666-4666-8666-666666666666.png";
    const foreign = "77777777-7777-4777-8777-777777777777.png";
    const oldBytes = Buffer.from("old");
    const keptBytes = Buffer.from("kept");
    writeFileSync(join(attachments, oldName), oldBytes);
    writeFileSync(join(attachments, keptName), keptBytes);
    const t0 = 1_700_000_000_000;
    publishThreadPictures({
      threadId: "t1",
      folder,
      dataDir,
      now: t0,
      messages: [{ image: oldName, at: t0 }],
    });
    publishThreadPictures({
      threadId: "t1",
      folder,
      dataDir,
      now: t0 + 2 * 24 * 60 * 60 * 1000,
      messages: [{ image: keptName, at: t0 + 2 * 24 * 60 * 60 * 1000 }],
    });
    mkdirSync(join(folder, PICTURES_DIR), { recursive: true });
    writeFileSync(join(folder, PICTURES_DIR, foreign), Buffer.from("other-pc"));
    pruneSyncedPictures(folder, dataDir, t0 + PICTURE_MAX_AGE_MS + 24 * 60 * 60 * 1000);
    let oldGone = false;
    try {
      statSync(join(folder, PICTURES_DIR, oldName));
    } catch {
      oldGone = true;
    }
    expect(oldGone).toBe(true);
    expect(readFileSync(join(folder, PICTURES_DIR, keptName)).equals(keptBytes)).toBe(true);
    expect(readFileSync(join(folder, PICTURES_DIR, foreign)).equals(Buffer.from("other-pc"))).toBe(true);
    expect(readFileSync(join(attachments, oldName)).equals(oldBytes)).toBe(true);
    expect(readFileSync(join(attachments, keptName)).equals(keptBytes)).toBe(true);
  });

  it("keeps a picture sent this minute across a clock jump", () => {
    const folder = temp("pic-clock-");
    const dataDir = temp("pic-clock-data-");
    const name = "dddddddd-dddd-4ddd-8ddd-dddddddddddd.png";
    mkdirSync(join(dataDir, "attachments"), { recursive: true });
    writeFileSync(join(dataDir, "attachments", name), Buffer.from("new"));
    publishThreadPictures({ folder, dataDir, threadId: "t1", messages: [{ image: name, at: Date.now() }] });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + PICTURE_MAX_AGE_MS + 86_400_000);
    try {
      pruneSyncedPictures(folder, dataDir);
      expect(readFileSync(join(folder, PICTURES_DIR, name), "utf8")).toBe("new");
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps a prune entry while the picture cannot be deleted", () => {
    const folder = temp("pic-prune-locked-");
    const dataDir = temp("pic-prune-locked-a-");
    const attachments = join(dataDir, "attachments");
    mkdirSync(attachments, { recursive: true });
    const name = "dddddddd-dddd-4ddd-8ddd-dddddddddddd.png";
    writeFileSync(join(attachments, name), Buffer.from("locked"));
    const t0 = 1_700_000_000_000;
    publishThreadPictures({ folder, dataDir, threadId: "t1", now: t0, messages: [{ image: name, at: t0 }] });
    const dest = join(folder, PICTURES_DIR, name);
    rmSync(dest);
    mkdirSync(dest);
    const later = t0 + PICTURE_MAX_AGE_MS + 1;
    pruneSyncedPictures(folder, dataDir, later);
    expect(readFileSync(join(dataDir, "picture-sync.json"), "utf8").includes(name)).toBe(true);
    rmSync(dest, { recursive: true });
    pruneSyncedPictures(folder, dataDir, later);
    expect(readFileSync(join(dataDir, "picture-sync.json"), "utf8").includes(name)).toBe(false);
  });

  it("does not republish a picture once its message is 30 days old", () => {
    const folder = temp("pic-age-");
    const dataDir = temp("pic-age-a-");
    const attachments = join(dataDir, "attachments");
    mkdirSync(attachments, { recursive: true });
    const oldName = "88888888-8888-4888-8888-888888888888.png";
    const freshName = "99999999-9999-4999-8999-999999999999.png";
    const day = 24 * 60 * 60 * 1000;
    const t0 = 1_700_000_000_000;
    writeFileSync(join(attachments, oldName), Buffer.from("old-picture"));
    writeFileSync(join(attachments, freshName), Buffer.from("fresh-picture"));
    publishThreadPictures({
      threadId: "t1",
      folder,
      dataDir,
      now: t0,
      messages: [{ image: oldName, at: t0 }],
    });
    expect(readFileSync(join(folder, PICTURES_DIR, oldName)).equals(Buffer.from("old-picture"))).toBe(true);
    publishThreadPictures({
      threadId: "t1",
      folder,
      dataDir,
      now: t0 + 31 * day,
      messages: [{ image: oldName, at: t0 }],
    });
    let oldGone = false;
    try {
      statSync(join(folder, PICTURES_DIR, oldName));
    } catch {
      oldGone = true;
    }
    expect(oldGone).toBe(true);
    expect(readFileSync(join(dataDir, "picture-sync.json"), "utf8").includes(oldName)).toBe(false);
    publishThreadPictures({
      threadId: "t1",
      folder,
      dataDir,
      now: t0 + 29 * day,
      messages: [{ image: freshName, at: t0 }],
    });
    expect(readFileSync(join(folder, PICTURES_DIR, freshName)).equals(Buffer.from("fresh-picture"))).toBe(true);
  });

  it("publishes a recent picture from a clean synced thread once", async () => {
    const folder = temp("pic-backfill-");
    const dataDir = temp("pic-backfill-a-");
    const attachments = join(dataDir, "attachments");
    mkdirSync(attachments, { recursive: true });
    const name = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.png";
    const bytes = Buffer.from("backfill-pixels");
    writeFileSync(join(attachments, name), bytes);
    const now = 1_700_000_000_500;
    const threads = new Map<string, LocalThread>();
    threads.set("t1", {
      title: "Pics",
      createdAt: now,
      activeLeafId: "m1",
      messages: [{ id: "m1", role: "bot", kind: "screen", image: name, shown: true, at: now, parentId: null }],
    });
    const host = hostFor(dataDir, folder, threads);
    expect(uploadThread(host, BOT, "t1")).toBe("written");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const threadPath = join(folder, "threads", BOT, "t1.json");
    const threadBytes = readFileSync(threadPath);
    rmSync(join(folder, PICTURES_DIR), { recursive: true, force: true });
    rmSync(join(dataDir, "picture-sync.json"), { force: true });
    let reads = 0;
    const pass = () => publishUnsyncedPictures({
      rowFor: () => undefined,
      sentFiles: async () => [], syncs: () => true,
      folder,
      dataDir,
      now,
      threadIds: ["t1"],
      messagesFor: () => {
        reads += 1;
        return threads.get("t1")!.messages;
      },
    });
    pass();
    expect(reads).toBe(1);
    expect(readFileSync(join(folder, PICTURES_DIR, name)).equals(bytes)).toBe(true);
    expect(readFileSync(threadPath).equals(threadBytes)).toBe(true);
    pass();
    expect(reads).toBe(1);
    expect(readFileSync(threadPath).equals(threadBytes)).toBe(true);
  });

  it("retries a picture the next pass after publish fails", async () => {
    const folder = temp("pic-retry-");
    const dataDir = temp("pic-retry-a-");
    const attachments = join(dataDir, "attachments");
    mkdirSync(attachments, { recursive: true });
    const name = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.png";
    const bytes = Buffer.from("retry-pixels");
    writeFileSync(join(attachments, name), bytes);
    const now = 1_700_000_000_500;
    const messages = [{ id: "m1", role: "bot" as const, kind: "screen" as const, image: name, shown: true, at: now, parentId: null }];
    const threads = new Map<string, LocalThread>();
    threads.set("t1", { title: "Pics", createdAt: now, activeLeafId: "m1", messages });
    const host = hostFor(dataDir, folder, threads);
    expect(uploadThread(host, BOT, "t1")).toBe("written");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const threadPath = join(folder, "threads", BOT, "t1.json");
    const threadBytes = readFileSync(threadPath);
    rmSync(join(folder, PICTURES_DIR), { recursive: true, force: true });
    rmSync(join(dataDir, "picture-sync.json"), { force: true });
    writeFileSync(join(folder, PICTURES_DIR), "blocked");
    const input = {
      folder,
      dataDir,
      now,
      threadIds: ["t1"],
      messagesFor: () => messages,
      rowFor: () => messages[0],
      sentFiles: async () => [], syncs: () => true,
    };
    publishUnsyncedPictures(input);
    let blocked = true;
    try {
      statSync(join(folder, PICTURES_DIR, name));
    } catch {
      blocked = false;
    }
    expect(blocked).toBe(false);
    expect(readFileSync(threadPath).equals(threadBytes)).toBe(true);
    rmSync(join(folder, PICTURES_DIR), { force: true });
    publishUnsyncedPictures({ ...input, messagesFor: () => { throw new Error("scanned twice"); } });
    expect(readFileSync(join(folder, PICTURES_DIR, name)).equals(bytes)).toBe(true);
    expect(readFileSync(threadPath).equals(threadBytes)).toBe(true);
  });

  it("retries a picture from a scanned thread after its upload publish fails", () => {
    const folder = temp("pic-dirty-retry-");
    const dataDir = temp("pic-dirty-retry-a-");
    const attachments = join(dataDir, "attachments");
    mkdirSync(attachments, { recursive: true });
    const name = "cccccccc-cccc-4ccc-8ccc-cccccccccccc.png";
    const bytes = Buffer.from("dirty-retry-pixels");
    writeFileSync(join(attachments, name), bytes);
    const now = 1_700_000_000_500;
    const row = { id: "m1", image: name, at: now };
    const input = { folder, dataDir, now, threadIds: ["t1"], messagesFor: () => [], rowFor: () => row, sentFiles: async () => [], syncs: () => true };
    publishUnsyncedPictures(input);
    writeFileSync(join(folder, PICTURES_DIR), "blocked");
    publishThreadPictures({ folder, dataDir, threadId: "t1", now, messages: [row] });
    rmSync(join(folder, PICTURES_DIR), { force: true });
    publishUnsyncedPictures({ ...input, messagesFor: () => { throw new Error("scanned twice"); } });
    expect(readFileSync(join(folder, PICTURES_DIR, name)).equals(bytes)).toBe(true);
  });

  it("keeps queued pictures while the attachment folder is unavailable", () => {
    const folder = temp("pic-queue-");
    const dataDir = temp("pic-queue-a-");
    const attachments = join(dataDir, "attachments");
    const now = 1_700_000_000_500;
    const name = "queued.png";
    const input = { folder, dataDir, threadId: "t1", now, messages: [{ id: "m1", image: name, at: now }] };
    expect(publishThreadPictures({ ...input, messages: [] })).toBe(true);
    expect(publishThreadPictures(input)).toBe(false);
    mkdirSync(attachments);
    writeFileSync(join(attachments, name), "queued pixels");
    expect(publishThreadPictures(input)).toBe(true);
    expect(readFileSync(join(folder, PICTURES_DIR, name), "utf8")).toBe("queued pixels");
  });

  it("retries a missing picture when it returns and drops references that disappear or expire", () => {
    const folder = temp("pic-missing-");
    const dataDir = temp("pic-missing-a-");
    const attachments = join(dataDir, "attachments");
    const mirror = join(folder, PICTURES_DIR);
    const ledger = join(dataDir, "picture-sync.json");
    const now = 1_700_000_000_500;
    const rows = [
      { id: "missing", image: "missing.png", at: now },
      { id: "edited", image: "old-edit.png", at: now },
      { id: "expired", image: "old-age.png", at: now - PICTURE_MAX_AGE_MS + 1 },
    ];
    mkdirSync(attachments);
    for (const row of rows) writeFileSync(join(attachments, row.image), "pixels");
    const input = { folder, dataDir, now, threadIds: ["t1"], messagesFor: () => rows, rowFor: (_: string, id: string) => rows.find((row) => row.id === id), sentFiles: async () => [], syncs: () => true };
    writeFileSync(mirror, "blocked");
    publishUnsyncedPictures(input);
    expect(Object.keys(JSON.parse(readFileSync(ledger, "utf8")).pending)).toHaveLength(3);
    rmSync(mirror);
    rmSync(join(attachments, "missing.png"));
    rows[1]!.image = "new-edit.png";
    publishUnsyncedPictures({ ...input, now: now + 1 });
    expect(Object.values(JSON.parse(readFileSync(ledger, "utf8")).pending)).toEqual([
      expect.objectContaining({ rowId: "missing", name: "missing.png" }),
    ]);
    writeFileSync(join(attachments, "missing.png"), "restored pixels");
    publishUnsyncedPictures({ ...input, now: now + 2 });
    expect(readFileSync(join(mirror, "missing.png"), "utf8")).toBe("restored pixels");
    expect(JSON.parse(readFileSync(ledger, "utf8")).pending).toEqual({});
  });

  it("never publishes a picture older than 30 days from a clean thread", () => {
    const folder = temp("pic-old-backfill-");
    const dataDir = temp("pic-old-backfill-a-");
    const attachments = join(dataDir, "attachments");
    mkdirSync(attachments, { recursive: true });
    const name = "cccccccc-cccc-4ccc-8ccc-cccccccccccc.png";
    writeFileSync(join(attachments, name), Buffer.from("too-old"));
    const now = 1_700_000_000_000 + PICTURE_MAX_AGE_MS + 24 * 60 * 60 * 1000;
    publishUnsyncedPictures({
      folder,
      dataDir,
      now,
      threadIds: ["t1"],
      messagesFor: () => [{ image: name, at: 1_700_000_000_000 }],
      rowFor: () => undefined,
      sentFiles: async () => [], syncs: () => true,
    });
    let published = true;
    try {
      statSync(join(folder, PICTURES_DIR, name));
    } catch {
      published = false;
    }
    expect(published).toBe(false);
    let ledger = "";
    try {
      ledger = readFileSync(join(dataDir, "picture-sync.json"), "utf8");
    } catch {
      ledger = "";
    }
    expect(ledger.includes(name)).toBe(false);
  });

  it("brings in a picture asked for before its file reached the folder", async () => {
    const folder = temp("pic-late-");
    const attachments = join(temp("pic-late-a-"), "attachments");
    const landed: string[] = [];
    const arrivals = pictureArrivals(attachments, (name) => landed.push(name));
    try {
      arrivals.follow(folder);
      expect(arrivals.take("late.png")).toBe(false);
      writeFileSync(join(folder, PICTURES_DIR, "other.png"), "nobody asked");
      writeFileSync(join(folder, PICTURES_DIR, "late.png"), "late pixels");
      await vi.waitFor(() => expect(landed).toContain("late.png"));
      expect(landed).not.toContain("other.png");
      expect(readFileSync(join(attachments, "late.png"), "utf8")).toBe("late pixels");
    } finally {
      arrivals.follow(null);
    }
  });

  it("brings in a picture that landed while the folder was away or another one was picked", () => {
    const first = temp("pic-away-");
    const second = temp("pic-picked-");
    const attachments = join(temp("pic-away-a-"), "attachments");
    const landed: string[] = [];
    const arrivals = pictureArrivals(attachments, (name) => landed.push(name));
    try {
      arrivals.follow(join(first, "unplugged"));
      expect(arrivals.take("late.png")).toBe(false);
      mkdirSync(join(first, "unplugged", PICTURES_DIR), { recursive: true });
      writeFileSync(join(first, "unplugged", PICTURES_DIR, "late.png"), "late pixels");
      arrivals.follow(join(first, "unplugged"));
      expect(landed).toEqual(["late.png"]);
      expect(arrivals.take("elsewhere.png")).toBe(false);
      mkdirSync(join(second, PICTURES_DIR));
      writeFileSync(join(second, PICTURES_DIR, "elsewhere.png"), "other pixels");
      arrivals.follow(second);
      expect(landed).toEqual(["late.png", "elsewhere.png"]);
    } finally {
      arrivals.follow(null);
    }
  });

  it("lets go of a pictures folder that is deleted, and brings in what lands in the new one", async () => {
    const folder = temp("pic-deleted-");
    const attachments = join(temp("pic-deleted-a-"), "attachments");
    const landed: string[] = [];
    const arrivals = pictureArrivals(attachments, (name) => landed.push(name));
    try {
      arrivals.follow(folder);
      expect(arrivals.take("late.png")).toBe(false);
      rmSync(join(folder, PICTURES_DIR), { recursive: true });
      await vi.waitFor(() => {
        mkdirSync(join(folder, PICTURES_DIR), { recursive: true });
        writeFileSync(join(folder, PICTURES_DIR, "late.png"), "late pixels");
        arrivals.follow(folder);
        expect(landed).toEqual(["late.png"]);
      });
    } finally {
      arrivals.follow(null);
    }
  });

  it("never copies an attached file from outside the attachments folder, even one named like a picture", () => {
    const folder = temp("pic-bigfile-");
    const dataDir = temp("pic-bigfile-a-");
    mkdirSync(join(dataDir, "attachments"), { recursive: true });
    const wink = join(temp("pic-downloads-"), "Wink");
    mkdirSync(wink);
    const path = join(wink, "big.jpg");
    writeFileSync(path, Buffer.from("big-file-bytes"));
    publishThreadPictures({
      threadId: "t1",
      folder,
      dataDir,
      now: 1_700_000_000_000,
      messages: [{ role: "user", kind: "text", text: `<attached-file path="${path}" name="big.jpg" size="14" type="image/jpeg" />`, at: 1_700_000_000_000 }],
    });
    let published = true;
    try {
      statSync(join(folder, PICTURES_DIR, "big.jpg"));
    } catch {
      published = false;
    }
    expect(published).toBe(false);
  });
});

describe("a picture sent to a bot that opens it as a file", () => {
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const NAME = "55555555-5555-4555-8555-555555555555.png";
  const now = 1_700_000_000_000;

  function pc(bytes = PNG) {
    const [folder, dataDir, second] = [temp("pic-file-"), temp("pic-file-a-"), join(temp("pic-file-b-"), "attachments")];
    const saved = join(dataDir, "attachments", NAME);
    mkdirSync(join(dataDir, "attachments"));
    writeFileSync(saved, bytes);
    return { folder, dataDir, saved, onSecondPc: () => pullSyncedPicture(folder, second, NAME) };
  }

  const line = (file: Partial<FileAttachment>, more: Partial<Message> = {}): Message => ({
    id: "m1", role: "user", kind: "text", at: now, ...more,
    text: composeMessage("look", [{ kind: "file", id: "f1", path: "C:\\Users\\me\\Pictures\\cat.png", name: "cat.png", size: PNG.length, type: "image/png", ...file }]),
  });

  it.each(["path", "copy"] as const)("reaches the second PC by the saved file its %s names", (by) => {
    const { folder, dataDir, saved, onSecondPc } = pc();
    const message = line({ [by]: saved });
    expect(hasThreadPictures(message)).toBe(true);
    publishThreadPictures({ folder, dataDir, threadId: "t1", messages: [message], now });
    expect(onSecondPc()).toBe(true);
  });

  it.each<[string, Partial<Message>]>([
    ["a bot", { role: "bot" }],
    ["another bot", { from: { botId: "b2", name: "Scout", color: "blue" } }],
    ["a webhook", { webhook: true } as Partial<Message>],
    ["a teammate", { author: { kind: "person", id: "p1", name: "Mina" } }],
  ])("stays on its PC when %s wrote the line", (_who, more) => {
    const { folder, dataDir, saved, onSecondPc } = pc();
    publishThreadPictures({ folder, dataDir, threadId: "t1", messages: [line({ path: saved }, more)], now });
    expect(onSecondPc()).toBe(false);
  });

  it("stays on its PC when the saved file is no picture", () => {
    const { folder, dataDir, saved, onSecondPc } = pc(Buffer.from("%PDF-1.4 named like one"));
    publishThreadPictures({ folder, dataDir, threadId: "t1", messages: [line({ path: saved })], now });
    expect(onSecondPc()).toBe(false);
  });

  it("is looked for once more in a chat an older version went through, without reading the whole chat", async () => {
    const { folder, dataDir, saved, onSecondPc } = pc();
    const messagesFor = vi.fn(() => []);
    const sentFiles = vi.fn(async () => ["m1"]);
    const pass = () => publishUnsyncedPictures({ folder, dataDir, now, threadIds: ["t1"], messagesFor, rowFor: () => line({ path: saved }), sentFiles, syncs: () => true });
    const ledger = join(dataDir, "picture-sync.json");
    const olderKey = (key: string) => key.replace(":files:", ":");
    await pass();
    const first = JSON.parse(readFileSync(ledger, "utf8"));
    writeFileSync(ledger, JSON.stringify({ ...first, scanned: first.scanned.map(olderKey) }));
    await pass();
    await pass();
    expect(sentFiles.mock.calls).toEqual([["t1", now - PICTURE_MAX_AGE_MS]]);
    expect(onSecondPc()).toBe(true);
    // an older version ran in between and noted the chat its own way
    writeFileSync(ledger, JSON.stringify({ ...first, scanned: [...first.scanned, ...first.scanned.map(olderKey)] }));
    await pass();
    await pass();
    expect(sentFiles).toHaveBeenCalledTimes(2);
    expect(messagesFor).toHaveBeenCalledOnce();
  });

  /** A chat with a line for each picture, noted by an older version. A pass finds the lines once `found` runs. */
  async function olderChat(...names: string[]) {
    const [folder, dataDir] = [temp("pic-older-"), temp("pic-older-a-")];
    mkdirSync(join(dataDir, "attachments"));
    const row = (name: string) => {
      const path = join(dataDir, "attachments", name);
      writeFileSync(path, PNG);
      return line({ path }, { id: name });
    };
    const rows = new Map(names.map((name) => [name, row(name)]));
    let found = () => {};
    const sentFiles = vi.fn(() => new Promise<string[]>((resolve) => { found = () => resolve(names); }));
    const input = { folder, dataDir, now, threadIds: ["t1"], messagesFor: () => [], rowFor: (_: string, id: string) => rows.get(id), sentFiles, syncs: () => true };
    const file = join(dataDir, "picture-sync.json");
    const ledger = () => JSON.parse(readFileSync(file, "utf8"));
    await publishUnsyncedPictures(input);
    writeFileSync(file, JSON.stringify({ ...ledger(), scanned: ledger().scanned.map((key: string) => key.replace(":files:", ":")) }));
    return { input, rows, row, sentFiles, found: () => found(), ledger, sent: () => existsSync(join(folder, PICTURES_DIR)) ? readdirSync(join(folder, PICTURES_DIR)).sort() : [] };
  }

  it("keeps the note of a picture sent while an older chat is looked through", async () => {
    const { input, row, found, ledger, sent } = await olderChat("old.png");
    const looked = publishUnsyncedPictures(input);
    publishThreadPictures({ ...input, threadId: "t1", messages: [row("new.png")] });
    found();
    await looked;
    expect(sent()).toEqual(["new.png", "old.png"]);
    expect(Object.keys(ledger().pictures).map((key) => key.split(":")[1]).sort()).toEqual(["new.png", "old.png"]);
  });

  it("stays on its PC when its older chat is deleted meanwhile", async () => {
    const { input, rows, found, ledger, sent } = await olderChat("old.png");
    const looked = publishUnsyncedPictures(input);
    rows.clear();
    dropPendingThreadPictures(input.dataDir, "t1");
    found();
    await looked;
    expect(sent()).toEqual([]);
    expect(ledger().scanned).toEqual([]);
  });

  it.each(["sync ends", "its line is deleted"])("stays on its PC when %s while its copy is written", async (what) => {
    const { input, rows, found, sent } = await olderChat("old.png");
    let on = true;
    const syncs = () => {
      if (sent().includes("old.png.tmp")) {
        if (what === "sync ends") on = false;
        else rows.clear();
      }
      return on;
    };
    const looked = publishUnsyncedPictures({ ...input, syncs });
    found();
    await looked;
    expect(sent()).toEqual([]);
    const again = publishUnsyncedPictures(input);
    found();
    await again;
    expect(sent()).toEqual(what === "sync ends" ? ["old.png"] : []);
  });

  it("follows at the next start when Wink closed on the way through an older chat", async () => {
    const { input, found, ledger, sent } = await olderChat("one.png", "two.png");
    const looked = publishUnsyncedPictures({ ...input, syncs: () => !sent().includes("one.png") });
    found();
    await looked;
    expect(sent()).toEqual(["one.png"]);
    expect(Object.keys(ledger().pictures)).toContainEqual(expect.stringMatching(/:one\.png$/));
    writeFileSync(join(input.folder, PICTURES_DIR, "two.png.tmp"), "cut sh");
    const again = publishUnsyncedPictures(input);
    found();
    await again;
    expect(sent()).toEqual(["one.png", "two.png"]);
    expect(ledger().scanned).toEqual([expect.stringMatching(/:files:t1$/)]);
  });

  it.each<[string, (path: string) => void]>([
    ["no picture", (path) => writeFileSync(path, "%PDF-1.4 named like one")],
    ["empty", (path) => writeFileSync(path, "")],
    ["a link", (path) => { rmSync(path); symlinkSync(temp("pic-elsewhere-"), path, "junction"); }],
  ])("stays on its PC when the file an older chat names is %s", async (_what, spoil) => {
    const { input, found, ledger, sent } = await olderChat("old.png");
    spoil(join(input.dataDir, "attachments", "old.png"));
    const looked = publishUnsyncedPictures(input);
    found();
    await looked;
    expect(sent()).toEqual([]);
    expect(ledger()).toMatchObject({ pictures: {}, pending: {} });
  });

  it("follows on the next pass when its copy fails", async () => {
    const { input, row, found, ledger, sent } = await olderChat("old.png");
    // a folder in the way of the copy
    mkdirSync(join(input.folder, PICTURES_DIR, "old.png.tmp", "x"), { recursive: true });
    const looked = publishUnsyncedPictures(input);
    found();
    await looked;
    expect(Object.values(ledger().pending)).toEqual([expect.objectContaining({ rowId: "old.png", name: "old.png" })]);
    await publishUnsyncedPictures({ ...input, rowFor: () => row("old.png") });
    expect(sent()).toContain("old.png");
    expect(ledger().pending).toEqual({});
  });

  it("is looked for by one pass at a time", async () => {
    const { input, sentFiles, found, sent } = await olderChat("old.png");
    const looked = publishUnsyncedPictures(input);
    await publishUnsyncedPictures(input);
    expect(sentFiles).toHaveBeenCalledOnce();
    found();
    await looked;
    expect(sent()).toEqual(["old.png"]);
  });
});
