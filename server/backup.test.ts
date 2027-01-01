import { createHash, Hash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeTestData, testHome } from "./testing/test-home.ts";

import type { Message } from "./store.ts";

const copyPlan = vi.hoisted(() => ({
  fail: null as string | null,
  file: null as { path: string; code: string } | null,
  blocked: null as string | null,
}));
const modes = vi.hoisted(() => new Map<string, number>());
const saves = vi.hoisted(() => [] as Array<{ minAgeMs?: number; pauseMs?: number }>);
const rests = vi.hoisted(() => [] as unknown[]);

vi.mock("node:timers/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:timers/promises")>();
  return {
    ...actual,
    setTimeout: (ms?: number) => {
      rests.push(ms);
      return actual.setTimeout(ms);
    },
  };
});

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(entry: string | URL, options: import("node:worker_threads").WorkerOptions = {}) {
        if (options.workerData?.syncFolders) saves.push(options.workerData);
        super(entry, options);
      }
    },
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    // Windows keeps no owner modes, so the ones asked for are kept here.
    chmodSync: (path: string, mode: number) => { modes.set(path, mode); },
    mkdirSync: (path: string, options?: { mode?: number }) => {
      if (options?.mode !== undefined) modes.set(path, options.mode);
      return actual.mkdirSync(path, options);
    },
    statSync: (path: string, options?: object) => {
      const stat = actual.statSync(path, options);
      if (stat && modes.has(path)) Object.assign(stat, { mode: modes.get(path) });
      return stat;
    },
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) => {
      if (copyPlan.blocked === args[0]) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return actual.readdirSync(...args);
    },
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
      const file = copyPlan.file;
      if (file && file.path === args[0] && ["EACCES", "ENOENT"].includes(file.code)) throw Object.assign(new Error(file.code), file);
      return actual.lstatSync(...args);
    },
    // A file another program holds can be neither copied nor read.
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const file = copyPlan.file;
      if (file?.code === "EBUSY" && file.path === args[0]) throw Object.assign(new Error(file.code), { ...file, syscall: "open" });
      return actual.readFileSync(...args);
    },
    copyFileSync: (...args: Parameters<typeof actual.copyFileSync>) => {
      const file = copyPlan.file;
      if (file && file.path === args[0]) {
        throw Object.assign(new Error(file.code), { ...file, syscall: "copyfile", dest: args[1] });
      }
      if (copyPlan.fail) throw Object.assign(new Error(copyPlan.fail), { code: copyPlan.fail });
      return actual.copyFileSync(...args);
    },
    linkSync: (...args: Parameters<typeof actual.linkSync>) => {
      if (copyPlan.fail) throw Object.assign(new Error(copyPlan.fail), { code: copyPlan.fail });
      return actual.linkSync(...args);
    },
  };
});

vi.resetModules();
const { BACKUP_MAX_BYTES, DATA_DIR, backupSettings } = await import("./config.ts");
const { appendMessage, closeMessageDb, updateMessage, withMessageTransaction } = await import("./message-db.ts");
const {
  BACKUP_FILE_LIMIT, backupBytes, backupFailure, keptBackups, latestBackup, listBackups,
  readBackupBot, readBackupThread, runBackupWorker, startBackups, writeBackup,
} = await import("./backup.ts");

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const roots: string[] = [];
const msg = (id: string, text: string): Message => ({ id, role: "user", kind: "text", at: 1, text, parentId: null });

function temp(): string {
  const root = mkdtempSync(join(tmpdir(), "backup-"));
  roots.push(root);
  return root;
}

function seed(rows = 3, chats = 0) {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify([
    { id: "atlas", name: "Atlas", threadId: "t-atlas", tasks: [{ threadId: "t-atlas-2", title: "Two", createdAt: 1 }] },
  ]));
  writeFileSync(join(DATA_DIR, "groups.json"), JSON.stringify([{ id: "team", name: "Team", threadId: "t-room" }]));
  writeFileSync(join(DATA_DIR, "routines.json"), JSON.stringify({ routines: [{ id: "daily" }], runs: [] }));
  writeFileSync(join(DATA_DIR, "routines-github.json"), JSON.stringify({ routines: [{ id: "review" }], deliveries: {}, waiting: {} }));
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ xai: { key: "xai-secret" }, profile: { name: "Ed" } }));
  const threads = ["t-atlas", "t-atlas-2", "t-room", ...Array.from({ length: chats }, (_, i) => `t-run-${i}`)];
  for (const thread of threads) for (let i = 0; i < rows; i++) appendMessage(thread, msg(`${thread}-${i}`, `${thread} line ${i} ${"words ".repeat(20)}`));
  const desk = join(DATA_DIR, "workspaces", "atlas");
  mkdirSync(join(desk, "memory"), { recursive: true });
  writeFileSync(join(desk, "MEMORY.md"), "# Memory\n- likes green tea\n");
  writeFileSync(join(desk, "memory", "tea.md"), "green");
  writeFileSync(join(desk, "notes.txt"), "draft");
  writeFileSync(join(desk, "movie.mp4"), "");
  truncateSync(join(desk, "movie.mp4"), BACKUP_FILE_LIMIT);
  mkdirSync(join(DATA_DIR, "attachments"), { recursive: true });
  writeFileSync(join(DATA_DIR, "attachments", "cat.png"), "png");
}

const options = (dir: string, now = Date.now()) => ({ dataDir: DATA_DIR, dir, maxBytes: BACKUP_MAX_BYTES, syncFolders: [], now });

function files(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

beforeEach(() => {
  copyPlan.fail = null;
  copyPlan.file = null;
  copyPlan.blocked = null;
});

afterEach(() => {
  vi.useRealTimers();
  closeMessageDb();
  const link = join(DATA_DIR, "workspaces", "atlas", "project");
  if (existsSync(link)) unlinkSync(link);
  removeTestData(DATA_DIR);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("backup place", () => {
  it("defaults to a visible Wink Backups folder in the home folder with a 2 GB cap", () => {
    expect(backupSettings(temp())).toEqual({ dir: join(testHome(), "Wink Backups"), maxBytes: 2 * 1024 ** 3 });
  });

  it("reads the folder and cap from backup.json, a file of their own", () => {
    const dataDir = temp();
    writeFileSync(join(dataDir, "backup.json"), JSON.stringify({ dir: join(dataDir, "..", "elsewhere"), maxBytes: 5 }));
    expect(backupSettings(dataDir)).toEqual({ dir: join(dataDir, "..", "elsewhere"), maxBytes: 5 });
  });

  it("refuses a place inside Wink's data folder or a sync folder", async () => {
    seed();
    await expect(writeBackup(options(join(DATA_DIR, "backups")))).rejects.toThrow("Wink's data folder");
    const sync = temp();
    await expect(writeBackup({ ...options(join(sync, "Wink Backups")), syncFolders: [sync] })).rejects.toThrow("sync folder");
    expect(existsSync(join(DATA_DIR, "backups"))).toBe(false);
    expect(readdirSync(sync)).toEqual([]);
  });
});

describe("writeBackup", () => {
  async function editedAtlas() {
    seed();
    const dir = join(temp(), "Wink Backups");
    const at = 1_750_000_000_000;
    await writeBackup({ ...options(dir, at), pauseMs: 0 });
    const old = latestBackup(dir)!;
    const desk = join(DATA_DIR, "workspaces", "atlas");
    const file = join(desk, "memory", "tea.md");
    // A different size rules out a hard link to the earlier copy.
    writeFileSync(file, "oolong");
    writeFileSync(join(desk, "notes.txt"), "edited draft");
    appendMessage("t-atlas", msg("latest", "bring tea"));
    return { file, old, next: { ...options(dir, at + 1), pauseMs: 0 } };
  }

  it("rests between chats, and not at all for a person who waits", async () => {
    seed();
    const dir = join(temp(), "Wink Backups");
    const at = 1_750_000_000_000;
    rests.length = 0;
    await writeBackup(options(dir, at));
    expect(rests).toEqual([5, 5, 5]);
    rests.length = 0;
    // a timer of 0 ms still takes 15 on Windows
    await writeBackup({ ...options(dir, at + 1), pauseMs: 0 });
    expect(rests).toEqual([]);
  });

  it("keeps the last readable note alongside the new chat and other edits", async () => {
    const { file, next } = await editedAtlas();
    copyPlan.file = { path: file, code: "EBUSY" };

    const summary = await writeBackup(next);

    expect(summary).toMatchObject({
      chats: 3, rows: 10, bots: 1, rooms: 1, routines: 2,
      files: 3, memoryFiles: 2, attachments: 1, skipped: 2,
    });
    const entries = listBackups(next.dir);
    expect(entries).toHaveLength(2);
    const entry = entries[0]!;
    expect(entry.summary).toEqual(summary);
    const bot = readBackupBot(entry.path, "atlas")!;
    expect(bot.bot.name).toBe("Atlas");
    expect(readBackupThread(entry.path, "t-atlas")?.messages).toContainEqual(msg("latest", "bring tea"));
    expect(readBackupThread(entry.path, "t-room")?.messages).toHaveLength(3);
    expect(readFileSync(join(bot.folder!, "notes.txt"), "utf8")).toBe("edited draft");
    expect(readFileSync(join(bot.folder!, "MEMORY.md"), "utf8")).toContain("green tea");
    expect(readFileSync(join(bot.folder!, "memory", "tea.md"), "utf8")).toBe("green");
    expect(existsSync(join(bot.folder!, "movie.mp4"))).toBe(false);
    expect(readFileSync(join(entry.path, "attachments", "cat.png"), "utf8")).toBe("png");
  });

  it("keeps a locked note through ten saves on the same day and takes the edit once unlocked", async () => {
    const { file, next } = await editedAtlas();
    copyPlan.file = { path: file, code: "EBUSY" };
    const tea = () => listBackups(next.dir).map(({ path }) => readFileSync(join(path, "bots", "atlas", "memory", "tea.md"), "utf8"));
    for (let i = 0; i < 10; i++) {
      await writeBackup({ ...next, now: next.now + i });
      expect(tea()).toEqual(["green", "green"]);
    }
    copyPlan.file = null;
    await writeBackup({ ...next, now: next.now + 10 });
    expect(tea()).toEqual(["oolong", "green"]);
  });

  it.each(["listing", "folder", "file"])("keeps the saved notes through a blocked %s", async (part) => {
    const { file, next } = await editedAtlas();
    const folder = join(DATA_DIR, "workspaces", "atlas", "memory");
    if (part === "listing") copyPlan.blocked = folder;
    else copyPlan.file = { path: part === "folder" ? folder : file, code: "EACCES" };
    expect(await writeBackup(next)).toMatchObject({ files: 3, memoryFiles: 2, skipped: 2 });
    const path = latestBackup(next.dir)!.path;
    expect(readFileSync(join(path, "bots", "atlas", "memory", "tea.md"), "utf8")).toBe("green");
  });

  it("keeps only the saved settings when config cannot be read", async () => {
    const { next } = await editedAtlas();
    copyPlan.file = { path: join(DATA_DIR, "config.json"), code: "EBUSY" };
    expect(await writeBackup(next)).toMatchObject({ skipped: 2 });
    expect(JSON.parse(readFileSync(join(latestBackup(next.dir)!.path, "settings.json"), "utf8"))).toEqual({ profile: { name: "Ed" } });
  });

  it.each(["deleted", "removed after listing", "too large"])("leaves a previously saved note out when it is %s", async (change) => {
    const { file, next } = await editedAtlas();
    if (change === "deleted") unlinkSync(file);
    else if (change === "removed after listing") copyPlan.file = { path: file, code: "ENOENT" };
    else truncateSync(file, BACKUP_FILE_LIMIT);
    await writeBackup(next);
    expect(existsSync(join(latestBackup(next.dir)!.path, "bots", "atlas", "memory", "tea.md"))).toBe(false);
  });

  it("leaves the earlier backup intact when its copy also cannot be read", async () => {
    const { old, next } = await editedAtlas();
    copyPlan.blocked = join(DATA_DIR, "workspaces", "atlas", "memory");
    copyPlan.file = { path: join(old.path, "bots", "atlas", "memory", "tea.md"), code: "EACCES" };
    await expect(writeBackup(next)).rejects.toMatchObject({ code: "EACCES" });
    expect(listBackups(next.dir)).toEqual([old]);
  });

  it("finishes the first backup with a locked note", async () => {
    seed();
    const dir = temp();
    copyPlan.file = { path: join(DATA_DIR, "workspaces", "atlas", "MEMORY.md"), code: "EBUSY" };
    expect(await writeBackup(options(dir))).toMatchObject({ files: 2, memoryFiles: 1, skipped: 2 });
    expect(existsSync(join(latestBackup(dir)!.path, "bots", "atlas", "MEMORY.md"))).toBe(false);
  });

  it("A drive that fills up while saving a bot file leaves the earlier backup intact and no new one", async () => {
    const { file, old, next } = await editedAtlas();
    copyPlan.file = { path: file, code: "ENOSPC" };

    const failure = await writeBackup(next).catch((error: unknown) => error);

    expect(backupFailure(failure)).toBe("the disk is full");
    expect(listBackups(next.dir)).toEqual([old]);
    const bot = readBackupBot(old.path, "atlas")!;
    expect(readFileSync(join(bot.folder!, "memory", "tea.md"), "utf8")).toBe("green");
    expect(readFileSync(join(bot.folder!, "notes.txt"), "utf8")).toBe("draft");
  });

  it("writes every chat, the lists, settings without keys, memory and small files, summary last", async () => {
    seed();
    const dir = join(temp(), "Wink Backups");
    const summary = await writeBackup(options(dir));
    expect(summary).toMatchObject({ chats: 3, rows: 9, bots: 1, rooms: 1, routines: 2, memoryFiles: 2, files: 3, attachments: 1 });
    const [entry] = listBackups(dir);
    expect(entry.summary).toEqual(summary);
    expect(existsSync(join(entry.path, "routines-github.json"))).toBe(true);
    expect(readBackupThread(entry.path, "t-room")?.messages.map((m) => m.id)).toEqual(["t-room-0", "t-room-1", "t-room-2"]);
    const bot = readBackupBot(entry.path, "atlas");
    expect(bot?.bot.name).toBe("Atlas");
    expect(bot?.threads.map((thread) => thread.threadId)).toEqual(["t-atlas", "t-atlas-2"]);
    expect(readFileSync(join(bot!.folder!, "memory", "tea.md"), "utf8")).toBe("green");
    expect(existsSync(join(bot!.folder!, "movie.mp4"))).toBe(false);
    const settings = readFileSync(join(entry.path, "settings.json"), "utf8");
    expect(settings).toContain("Ed");
    expect(settings).not.toContain("xai-secret");
    const summaryAt = statSync(join(entry.path, "summary.json")).mtimeMs;
    for (const file of files(entry.path)) expect(statSync(file).mtimeMs).toBeLessThanOrEqual(summaryAt);
  });

  it("keeps every backup to this account on Mac and Linux, an open earlier one once, and leaves Windows alone", async () => {
    seed();
    const dir = join(temp(), "Wink Backups");
    const on = (platform: string) => vi.spyOn(process, "platform", "get").mockReturnValue(platform as NodeJS.Platform);
    const kinds = (root: string, kind: "isFile" | "isDirectory") => readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry[kind]()).map((entry) => modes.get(join(entry.parentPath, entry.name)));
    const spy = on("win32");
    try {
      const at = Date.now();
      await writeBackup(options(dir, at));
      const old = latestBackup(dir)!.path;
      const first = files(old);
      expect(first.length).toBeGreaterThan(5);
      expect(first.some((file) => modes.has(file))).toBe(false);
      modes.clear();
      on("linux");
      await writeBackup(options(dir, at + DAY));
      const next = latestBackup(dir)!.path;
      for (const path of [dir, old, next]) expect(modes.get(path)).toBe(0o700);
      for (const path of [old, next]) {
        expect(new Set(kinds(path, "isDirectory"))).toEqual(new Set([0o700]));
        expect(new Set(kinds(path, "isFile"))).toEqual(new Set([0o600]));
      }
      for (const file of first) modes.delete(file);
      await writeBackup(options(dir, at + 2 * DAY));
      expect(first.some((file) => modes.has(file))).toBe(false);
    } finally {
      spy.mockRestore();
      modes.clear();
    }
  });

  it("never follows a link inside a bot folder", async () => {
    seed();
    const project = temp();
    writeFileSync(join(project, "secret.txt"), "keep me");
    symlinkSync(project, join(DATA_DIR, "workspaces", "atlas", "project"), "junction");
    const dir = join(temp(), "Wink Backups");
    const summary = await writeBackup(options(dir));
    expect(files(dir).some((file) => file.endsWith("secret.txt"))).toBe(false);
    expect(summary?.files).toBe(3);
    expect(readFileSync(join(project, "secret.txt"), "utf8")).toBe("keep me");
  });

  it("adds under 1 MB when nothing changed", async () => {
    seed();
    appendMessage("t-room", msg("noise", randomBytes(1024 ** 2).toString("base64")));
    const dir = join(temp(), "Wink Backups");
    const now = Date.now();
    await writeBackup(options(dir, now - HOUR));
    const first = backupBytes(listBackups(dir));
    const second = await writeBackup(options(dir, now));
    expect(first).toBeGreaterThan(1024 ** 2);
    expect(second?.addedBytes).toBeLessThan(1024 ** 2);
    expect(backupBytes(listBackups(dir)) - first).toBeLessThan(1024 ** 2);
  });

  it("hashes a long chat in parts and keeps its exact JSON lines", async () => {
    const rows = Array.from({ length: 80 }, (_, i) => msg(String(i), "한글 🌱\n".repeat(4096)));
    withMessageTransaction(() => {
      for (const row of rows) appendMessage("long", row);
    });
    const dir = join(temp(), "Wink Backups");
    const update = vi.spyOn(Hash.prototype, "update");
    try {
      await writeBackup(options(dir));
      expect(Math.max(...update.mock.calls.map(([part]) => Buffer.byteLength(part)))).toBeLessThan(1024 ** 2);
    } finally {
      update.mockRestore();
    }
    const { path } = listBackups(dir)[0]!;
    const chat = readBackupThread(path, "long")!;
    expect(chat.messages).toEqual(rows);
    const header = { threadId: "long", activeLeafId: rows.at(-1)!.id };
    const text = [header, ...rows].map((row) => JSON.stringify(row) + "\n").join("");
    const index = JSON.parse(readFileSync(join(path, "chats", "index.json"), "utf8"));
    expect(index.long).toMatchObject({ rows: rows.length, sha: createHash("sha256").update(text).digest("hex") });
  });

  it("backs up an edit even when the row count and head stay the same", async () => {
    const dir = join(temp(), "Wink Backups");
    const now = Date.now();
    appendMessage("chat", msg("a", "first"));
    appendMessage("chat", msg("b", "last"));
    await writeBackup(options(dir, now - HOUR));
    updateMessage("chat", msg("a", "edited"));
    await writeBackup(options(dir, now));
    expect(listBackups(dir).map(({ path }) => readBackupThread(path, "chat")?.messages[0]?.text)).toEqual(["edited", "first"]);
  });

  it("does not count attachments Wink still holds", async () => {
    seed();
    writeFileSync(join(DATA_DIR, "attachments", "cat.png"), Buffer.alloc(500_000));
    const dir = join(temp(), "Wink Backups");
    await writeBackup(options(dir));
    expect(backupBytes(listBackups(dir))).toBeLessThan(500_000);
  });

  it("keeps earlier backups and lists nothing new when a backup fails", async () => {
    seed();
    const dir = join(temp(), "Wink Backups");
    const now = Date.now();
    await writeBackup(options(dir, now - HOUR));
    copyPlan.fail = "ENOSPC";
    const failure = await writeBackup(options(dir, now)).catch((error: unknown) => error);
    expect(backupFailure(failure)).toBe("the disk is full");
    const entries = listBackups(dir);
    expect(entries).toHaveLength(1);
    expect(readdirSync(dir).filter((name) => name !== "README.txt")).toEqual([entries[0].name]);
    expect(readBackupThread(entries[0].path, "t-atlas")?.messages).toHaveLength(3);
  });

  it("keeps the chat part of a measured-size history under 60 MB", async () => {
    // 35,000 rows shaped like the measured set; the 350,000-row copy is timed outside CI.
    const words = "the bot read the file and wrote a short plan then ran the tests and fixed two lines in the server".split(" ");
    let seedValue = 7;
    const pick = () => words[(seedValue = (seedValue * 48271) % 2147483647) % words.length];
    mkdirSync(DATA_DIR, { recursive: true });
    withMessageTransaction(() => {
      for (let row = 0; row < 35_000; row++) {
        const text = Array.from({ length: 60 + (row % 80) }, pick).join(" ");
        appendMessage(`t-${row % 48}`, { ...msg(`m-${row}`, text), at: 1_700_000_000_000 + row * 1000, role: row % 2 ? "bot" : "user" });
      }
    });
    const dir = join(temp(), "Wink Backups");
    const summary = await writeBackup(options(dir));
    const chatBytes = files(join(listBackups(dir)[0].path, "chats")).reduce((sum, file) => sum + statSync(file).size, 0);
    expect(summary?.rows).toBe(35_000);
    expect(chatBytes * 10).toBeLessThan(60 * 1024 ** 2);
  }, 60_000);
});

describe("backup worker", () => {
  it("never lists a backup cut off half way", async () => {
    seed(2, 30);
    const dir = join(temp(), "Wink Backups");
    const run = runBackupWorker({ ...options(dir), pauseMs: 100 });
    run.done.catch(() => {});
    await vi.waitFor(() => expect(readdirSync(dir).some((name) => existsSync(join(dir, name, "chats")))).toBe(true), { timeout: 15_000 });
    await run.stop();
    expect(listBackups(dir)).toEqual([]);
    expect(readdirSync(dir).filter((name) => name !== "README.txt")).toHaveLength(1);
    await writeBackup(options(dir));
    expect(readdirSync(dir).filter((name) => name !== "README.txt")).toEqual([listBackups(dir)[0].name]);
  });

  it("runs off the main thread: the server answers a bot list while it runs", async () => {
    seed(2, 20);
    const server = createServer((_req, res) => res.end(readFileSync(join(DATA_DIR, "bots.json"))));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const delay = monitorEventLoopDelay({ resolution: 10 });
    try {
      const dir = join(temp(), "Wink Backups");
      let finished = false;
      const run = runBackupWorker({ ...options(dir), pauseMs: 50 });
      void run.done.then(() => { finished = true; });
      delay.enable();
      const started = performance.now();
      const bots = await (await fetch(`http://127.0.0.1:${port}/api/bots`)).json() as Array<{ id: string }>;
      const answered = performance.now() - started;
      expect(bots[0].id).toBe("atlas");
      expect(finished).toBe(false);
      await run.done;
      delay.disable();
      expect(answered).toBeLessThan(500);
      expect(delay.max / 1e6).toBeLessThan(200);
      expect(listBackups(dir)).toHaveLength(1);
      expect(readFileSync(join(dir, "README.txt"), "utf8")).toMatch(/^Wink Backups[\s\S]*Wink 백업/);
    } finally {
      server.close();
    }
  });
});

describe("keeping", () => {
  it("leaves a person's dated folder beside the daily backups", async () => {
    seed(1);
    const dir = join(temp(), "Wink Backups");
    const now = new Date(2026, 11, 31, 12, 30).getTime();
    await writeBackup(options(dir, now - DAY));
    const dated = join(dir, "2026-12-31-123000");
    mkdirSync(dated);
    writeFileSync(join(dated, "bots.json"), "[]");
    writeFileSync(join(dated, "shopping.txt"), "tea and apples");
    await writeBackup(options(dir, now));
    expect(listBackups(dir).map(({ summary }) => summary.at)).toEqual([now, now - DAY]);
    expect(readFileSync(join(dated, "shopping.txt"), "utf8")).toBe("tea and apples");
  });

  it("keeps 7 daily and 4 weekly, never the newest two lost", () => {
    const start = new Date(2026, 9, 1, 12).getTime();
    const ats = Array.from({ length: 40 }, (_, day) => start + day * DAY).reverse();
    ats.splice(1, 0, ats[0] - HOUR);
    const kept = [...keptBackups(ats)].sort((a, b) => a - b);
    expect(kept.slice(0, 2)).toEqual([0, 1]);
    expect(kept.filter((index) => ats[index] > ats[0] - 7 * DAY)).toHaveLength(8);
    expect(kept.length).toBeLessThanOrEqual(2 + 7 + 4);
    expect(Math.min(...kept.map((index) => ats[index]))).toBeLessThan(ats[0] - 14 * DAY);
  });

  it("drops the oldest first to stay under the cap, never the newest two", async () => {
    seed(400);
    const dir = join(temp(), "Wink Backups");
    const now = Date.now();
    for (const [step, text] of ["one", "two", "three"].entries()) {
      appendMessage("t-atlas", msg(`change-${text}`, text.repeat(5000)));
      await writeBackup({ ...options(dir, now - (2 - step) * DAY), maxBytes: 1 });
    }
    expect(listBackups(dir).map((entry) => entry.summary.at)).toEqual([now, now - DAY]);
  });

  it("keeps the copies from before a loss when the ones after it go over the cap", async () => {
    seed(400);
    const dir = join(temp(), "Wink Backups");
    const lost = new Date(2026, 9, 5, 12).getTime();
    const copy = (at: number) => writeBackup({ ...options(dir, at), maxBytes: 1 });
    await copy(lost - 2 * DAY);
    await copy(lost - DAY);
    closeMessageDb();
    removeTestData(DATA_DIR);
    mkdirSync(DATA_DIR, { recursive: true });
    for (const day of [0, 1, 2]) await copy(lost + day * DAY);
    expect(listBackups(dir).map(({ summary }) => [(summary.at - lost) / DAY, summary.bots])).toEqual([[2, 0], [1, 0], [-1, 1], [-2, 1]]);
  });

  it("still copies daily beside a copy dated ahead, and keeps it out of the count", async () => {
    seed(400);
    const dir = join(temp(), "Wink Backups");
    const now = new Date(2026, 9, 5, 12).getTime();
    const daily = (at: number) => {
      appendMessage("t-atlas", msg(`at-${at}`, "words ".repeat(2000)));
      return writeBackup({ ...options(dir, at), maxBytes: 1, minAgeMs: DAY });
    };
    await daily(now + 40 * DAY);
    expect(await daily(now)).toMatchObject({ at: now });
    expect(await daily(now + HOUR)).toBeNull();
    await daily(now + DAY);
    await daily(now + 2 * DAY);
    expect(listBackups(dir).map((entry) => (entry.summary.at - now) / DAY)).toEqual([40, 2, 1]);
  });
});

describe("startBackups", () => {
  it("waits a few minutes after start and for no turn running, then backs up", async () => {
    seed();
    const dataDir = DATA_DIR;
    const dir = join(temp(), "Wink Backups");
    writeFileSync(join(dataDir, "backup.json"), JSON.stringify({ dir }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let busy = true;
    const log = vi.fn();
    const backups = startBackups({ dataDir, syncFolders: () => [], idle: () => !busy, log });
    try {
      vi.advanceTimersByTime(4 * 60_000);
      expect(existsSync(dir)).toBe(false);
      vi.advanceTimersByTime(2 * 60_000);
      expect(existsSync(dir)).toBe(false);
      busy = false;
      vi.advanceTimersByTime(60_000);
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining("backup: saved 3 chats and 1 bots")), { timeout: 15_000 });
      expect(latestBackup(dir)?.summary.bots).toBe(1);
    } finally {
      backups.stop();
    }
  });

  it("backs up once a day while bots work around the clock, resting between chats", async () => {
    seed();
    const dir = join(temp(), "Wink Backups");
    writeFileSync(join(DATA_DIR, "backup.json"), JSON.stringify({ dir }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    saves.length = 0;
    const log = vi.fn();
    const backups = startBackups({ dataDir: DATA_DIR, syncFolders: () => [], idle: () => false, log });
    const settled = () => vi.waitFor(() => expect(vi.getTimerCount()).toBe(1), { timeout: 15_000 });
    try {
      vi.advanceTimersByTime(19 * 60_000);
      expect(saves).toHaveLength(0);
      vi.advanceTimersByTime(60_000);
      expect(saves).toHaveLength(1);
      await settled();
      expect(log).toHaveBeenCalledWith(expect.stringContaining("backup: saved 3 chats and 1 bots"));
      vi.advanceTimersByTime(30 * 60_000);
      expect(saves).toHaveLength(2);
      await settled();
      expect(saves.map(({ minAgeMs, pauseMs }) => [minAgeMs, pauseMs])).toEqual(Array(2).fill([24 * 60 * 60_000, undefined]));
      expect(listBackups(dir)).toHaveLength(1);
    } finally {
      backups.stop();
      vi.useRealTimers();
    }
  });

  it("logs a failed backup in plain words", async () => {
    seed();
    const sync = temp();
    writeFileSync(join(DATA_DIR, "backup.json"), JSON.stringify({ dir: join(sync, "Wink Backups") }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const log = vi.fn();
    const backups = startBackups({ dataDir: DATA_DIR, syncFolders: () => [sync], idle: () => true, log });
    try {
      vi.advanceTimersByTime(5 * 60_000);
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringMatching(/^backup: failed, .*sync folder.*Earlier backups are kept\.$/)), { timeout: 15_000 });
    } finally {
      backups.stop();
    }
  });
});
