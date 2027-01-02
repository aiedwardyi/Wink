// Daily dated backups on the person's own disk, outside Wink's data folder
// and every sync folder. A dated folder counts only once summary.json, written
// last, is in it. Unchanged chats and files are hard links to the previous
// backup, attachments hard links to Wink's own copy, so a quiet day costs nothing.
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, createWriteStream, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync,
  type Stats,
} from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { createGzip, gunzipSync } from "node:zlib";

import { writeFileAtomic } from "./atomic.ts";
import { backupSettings } from "./config.ts";
import { openThreadExport } from "./message-db.ts";
import type { BotRecord, Message } from "./store.ts";

export const BACKUP_FILE_LIMIT = 10 * 1024 * 1024;
const FIRST_DELAY_MS = 5 * 60_000;
const BUSY_RETRY_MS = 60_000;
const BUSY_RETRIES = 15;
const CHECK_MS = 15 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const NAME = /^\d{4}-\d{2}-\d{2}-\d{6}(-\d+)?$/;
const SUMMARY = "summary.json";
const PENDING = ".wink-backup-pending";
const CHAT_INDEX = "index.json";
const SETTINGS_KEPT = ["profile", "rooms", "localVm", "features", "vps"];

export interface BackupOptions {
  dataDir: string;
  dir: string;
  maxBytes: number;
  syncFolders: readonly string[];
  /** README text for the backup place, written once. */
  note?: string;
  /** Skip when the newest backup is younger than this. */
  minAgeMs?: number;
  pauseMs?: number;
  now?: number;
}

export interface BackupSummary {
  at: number;
  chats: number;
  rows: number;
  bots: number;
  rooms: number;
  routines: number;
  memoryFiles: number;
  files: number;
  attachments: number;
  /** Unreadable originals count even when the last saved copy survives. */
  skipped: number;
  bytes: number;
  addedBytes: number;
}

export interface BackupEntry {
  name: string;
  path: string;
  summary: BackupSummary;
}

export interface BackupThread {
  threadId: string;
  activeLeafId: string | null;
  messages: Message[];
}

type ChatIndex = Record<string, { file: string; sha: string; rows: number }>;

const within = (child: string, parent: string) => {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

function backupPlaceError(dir: string, dataDir: string, syncFolders: readonly string[]): string | null {
  if (within(dir, dataDir)) return "backups cannot go inside Wink's data folder";
  if (syncFolders.some((folder) => within(dir, folder))) return "backups cannot go inside a sync folder, or they would reach your other PCs";
  return null;
}

export function backupFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOSPC") return "the disk is full";
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") return "Wink may not write to the backup folder";
  if (code === "ENOENT") return "the backup folder is not there";
  return error instanceof Error ? error.message : String(error);
}

/** Whether this folder is one backup, wherever it was moved. */
export function isBackup(dir: string): boolean {
  return NAME.test(basename(dir)) && [SUMMARY, "bots.json"].some((name) => existsSync(join(dir, name)));
}

/** Complete backups, newest first. */
export function listBackups(dir: string): BackupEntry[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((name) => NAME.test(name)).flatMap((name) => {
    const path = join(dir, name);
    try {
      const summary = JSON.parse(readFileSync(join(path, SUMMARY), "utf8")) as BackupSummary;
      return Number.isFinite(summary.at) ? [{ name, path, summary }] : [];
    } catch {
      return [];
    }
  }).sort((a, b) => b.summary.at - a.summary.at);
}

export function latestBackup(dir: string): BackupEntry | null {
  return listBackups(dir)[0] ?? null;
}

export function readBackupThread(path: string, threadId: string): BackupThread | null {
  const file = readChatIndex(path)[threadId]?.file;
  if (!file) return null;
  const [head, ...rows] = gunzipSync(readFileSync(join(path, "chats", file))).toString("utf8").split("\n").filter(Boolean);
  return { threadId, activeLeafId: (JSON.parse(head) as { activeLeafId: string | null }).activeLeafId, messages: rows.map((row) => JSON.parse(row) as Message) };
}

/** One bot as that backup saw it: its record, every task's chat and its folder copy. */
export function readBackupBot(path: string, botId: string): { bot: BotRecord; threads: BackupThread[]; folder: string | null } | null {
  const bot = (JSON.parse(readFileSync(join(path, "bots.json"), "utf8")) as BotRecord[]).find((candidate) => candidate.id === botId);
  if (!bot) return null;
  const threadIds = [...new Set([bot.threadId, ...(bot.tasks ?? []).map((task) => task.threadId)])];
  const folder = join(path, "bots", botId);
  return { bot, threads: threadIds.flatMap((threadId) => readBackupThread(path, threadId) ?? []), folder: existsSync(folder) ? folder : null };
}

/** Disk the backups hold: each file once, and nothing for a file Wink still keeps itself. */
export function backupBytes(entries: readonly BackupEntry[]): number {
  const files = new Map<bigint, { size: bigint; links: bigint; seen: bigint }>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        const stat = statSync(path, { bigint: true });
        const file = files.get(stat.ino) ?? { size: stat.size, links: stat.nlink, seen: 0n };
        file.seen++;
        files.set(stat.ino, file);
      }
    }
  };
  for (const entry of entries) walk(entry.path);
  let total = 0n;
  for (const file of files.values()) if (file.seen >= file.links) total += file.size;
  return Number(total);
}

const localDay = (at: number) => {
  const day = new Date(at);
  return `${day.getFullYear()}-${day.getMonth() + 1}-${day.getDate()}`;
};
const localWeek = (at: number) => {
  const day = new Date(at);
  day.setDate(day.getDate() - ((day.getDay() + 6) % 7));
  return localDay(day.getTime());
};

/** Indexes (newest first) the ladder keeps: the newest two, then the newest of each of 7 days and 4 weeks. */
export function keptBackups(ats: readonly number[]): Set<number> {
  const kept = new Set([0, 1].filter((index) => index < ats.length));
  const days = new Set<string>();
  const weeks = new Set<string>();
  ats.forEach((at, index) => {
    const day = localDay(at);
    if (!days.has(day) && days.size < 7) kept.add(index);
    days.add(day);
    const week = localWeek(at);
    if (!weeks.has(week) && weeks.size < 4) kept.add(index);
    weeks.add(week);
  });
  return kept;
}

function folderName(dir: string, at: number): string {
  const time = new Date(at);
  const two = (value: number) => String(value).padStart(2, "0");
  const base = `${time.getFullYear()}-${two(time.getMonth() + 1)}-${two(time.getDate())}-${two(time.getHours())}${two(time.getMinutes())}${two(time.getSeconds())}`;
  let name = base;
  for (let copy = 2; existsSync(join(dir, name)); copy++) name = `${base}-${copy}`;
  return name;
}

function readChatIndex(path: string): ChatIndex {
  try {
    return JSON.parse(readFileSync(join(path, "chats", CHAT_INDEX), "utf8")) as ChatIndex;
  } catch {
    return {};
  }
}

const readJson = (file: string, onError?: (error: unknown) => void): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    onError?.(error);
    return undefined;
  }
};

/** Only this account may open a backup. Links in it are never followed; a disk without owners keeps its own rule. */
function keepPrivate(path: string, inside = true): void {
  const stat = lstatSync(path);
  if (process.platform === "win32" || stat.isSymbolicLink()) return;
  try {
    chmodSync(path, stat.isDirectory() ? 0o700 : 0o600);
  } catch {
    return;
  }
  if (inside && stat.isDirectory()) for (const name of readdirSync(path)) keepPrivate(join(path, name));
}

// fs.rmSync empties a junction's target under Electron; the promise rm does not.
const remove = (path: string) => rm(path, { recursive: true, force: true });

export async function writeBackup(options: BackupOptions): Promise<BackupSummary | null> {
  const { dataDir, dir, now = Date.now(), pauseMs = 5 } = options;
  const refused = backupPlaceError(dir, dataDir, options.syncFolders);
  if (refused) throw new Error(refused);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const open = process.platform === "win32" ? [] : listBackups(dir).filter(({ path }) => statSync(path).mode & 0o077);
  if (open.length) keepPrivate(dir, false);
  for (const { path } of open) keepPrivate(path);
  const readme = join(dir, "README.txt");
  if (options.note && !existsSync(readme)) writeFileSync(readme, options.note, { mode: 0o600 });
  // a copy dated ahead of now was made while the clock was wrong and says nothing about its age
  const recent = listBackups(dir).find((entry) => entry.summary.at <= now);
  if (recent && now - recent.summary.at < (options.minAgeMs ?? 0)) return null;
  const previous = recent ?? latestBackup(dir);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !NAME.test(entry.name)) continue;
    const path = join(dir, entry.name);
    if (!existsSync(join(path, SUMMARY)) && readJson(join(path, PENDING)) === entry.name) await remove(path);
  }
  const target = join(dir, folderName(dir, now));
  mkdirSync(target, { mode: 0o700 });
  let summary: BackupSummary;
  try {
    writeFileSync(join(target, PENDING), JSON.stringify(basename(target)), { flag: "wx", mode: 0o600 });
    summary = await fill(target, previous?.path ?? null, { dataDir, now, pauseMs });
    unlinkSync(join(target, PENDING));
    writeFileAtomic(join(target, SUMMARY), JSON.stringify(summary, null, 2));
    keepPrivate(target);
  } catch (error) {
    await remove(target);
    throw error;
  }
  await prune(dir, options.maxBytes, now);
  return summary;
}

// Joining a whole chat can hold the rows, a two-byte string and its UTF-8 copy at once.
async function exportChat(source: ReturnType<typeof openThreadExport>, threadId: string, path?: string) {
  const hash = createHash("sha256");
  let rows = 0;
  function* chunks() {
    let text = JSON.stringify({ threadId, activeLeafId: source.activeLeafId(threadId) }) + "\n";
    for (const row of source.rows(threadId)) {
      text += row.json + "\n";
      rows++;
      if (text.length >= 64 * 1024) {
        yield Buffer.from(text);
        text = "";
      }
    }
    if (text) yield Buffer.from(text);
  }
  if (!path) {
    for (const chunk of chunks()) hash.update(chunk);
    return { sha: hash.digest("hex"), rows, addedBytes: 0 };
  }
  const out = createWriteStream(path);
  await pipeline(chunks(), async function* (parts) {
    for await (const chunk of parts) {
      hash.update(chunk);
      yield chunk;
    }
  }, createGzip(), out);
  return { sha: hash.digest("hex"), rows, addedBytes: out.bytesWritten };
}

async function fill(target: string, previous: string | null, { dataDir, now, pauseMs }: { dataDir: string; now: number; pauseMs: number }): Promise<BackupSummary> {
  const summary: BackupSummary = {
    at: now, chats: 0, rows: 0, bots: 0, rooms: 0, routines: 0, memoryFiles: 0, files: 0, attachments: 0, skipped: 0, bytes: 0, addedBytes: 0,
  };
  // Wink's own copy first (attachments only, never rewritten in place), then last backup's copy when size and time match.
  const put = (from: string, stat: Stats, to: string, before: string | null, shared: boolean) => {
    summary.bytes += stat.size;
    for (const source of [shared ? from : null, before]) {
      if (!source) continue;
      try {
        if (source === before) {
          const old = statSync(source);
          if (old.size !== stat.size || Math.abs(old.mtimeMs - stat.mtimeMs) >= 1) continue;
        }
        linkSync(source, to);
        return;
      } catch {
        /* copy below */
      }
    }
    copyFileSync(from, to);
    utimesSync(to, stat.atime, stat.mtime);
    summary.addedBytes += stat.size;
  };
  const carry = (error: unknown, to: string, before: string | null, onFile?: (rel: string) => void, rel = "") => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    summary.skipped++;
    if (!before) return;
    const stat = lstatSync(before, { throwIfNoEntry: false });
    if (stat?.isDirectory() && onFile) copyTree(before, to, before, false, onFile, rel);
    else if (stat?.isFile() && stat.size < BACKUP_FILE_LIMIT) {
      mkdirSync(dirname(to), { recursive: true });
      put(before, stat, to, null, true);
      onFile?.(rel);
    }
  };
  const copyTree = (from: string, to: string, before: string | null, shared: boolean, onFile: (rel: string) => void, rel = "") => {
    const skip = (error: unknown, name = "") => {
      if (from === before) throw error; // The last saved copy must survive a failed carry.
      carry(error, join(to, name), before && join(before, name), onFile, join(rel, name));
    };
    let names: string[];
    try {
      names = readdirSync(from);
    } catch (error) {
      return skip(error);
    }
    for (const name of names) {
      const source = join(from, name);
      let stat: Stats;
      try {
        // lstat: a junction or symlink is never followed.
        stat = lstatSync(source);
      } catch (error) {
        skip(error, name);
        continue;
      }
      if (stat.isSymbolicLink() || (stat.isFile() && stat.size >= BACKUP_FILE_LIMIT)) summary.skipped++;
      else if (stat.isDirectory()) copyTree(source, join(to, name), before && join(before, name), shared, onFile, join(rel, name));
      else if (stat.isFile()) {
        mkdirSync(to, { recursive: true });
        const file = join(to, name);
        try {
          put(source, stat, file, before && join(before, name), shared);
        } catch (error) {
          if (existsSync(file)) throw error;
          try {
            readFileSync(source);
          } catch (readError) {
            summary.bytes -= stat.size;
            skip(readError, name);
            continue;
          }
          throw error;
        }
        onFile(join(rel, name));
      }
    }
  };

  for (const name of ["bots.json", "groups.json", "routines.json", "routines-github.json"]) {
    const from = join(dataDir, name);
    if (existsSync(from)) put(from, statSync(from), join(target, name), previous && join(previous, name), false);
  }
  const length = (value: unknown) => (Array.isArray(value) ? value.length : 0);
  summary.bots = length(readJson(join(dataDir, "bots.json")));
  summary.rooms = length(readJson(join(dataDir, "groups.json")));
  for (const name of ["routines.json", "routines-github.json"]) summary.routines += length((readJson(join(dataDir, name)) as { routines?: unknown } | undefined)?.routines);
  const config = readJson(join(dataDir, "config.json"), (error) =>
    carry(error, join(target, "settings.json"), previous && join(previous, "settings.json")));
  if (config && typeof config === "object") {
    const kept = Object.fromEntries(Object.entries(config).filter(([key]) => SETTINGS_KEPT.includes(key)));
    writeFileSync(join(target, "settings.json"), JSON.stringify(kept, null, 2));
  }

  const database = join(dataDir, "messages.db");
  if (existsSync(database)) {
    const chats = join(target, "chats");
    mkdirSync(chats);
    const before = previous ? readChatIndex(previous) : {};
    const index: ChatIndex = Object.create(null);
    const source = openThreadExport(database);
    try {
      for (const { id: threadId, rows } of source.threads()) {
        const file = `${createHash("sha256").update(threadId).digest("hex").slice(0, 24)}.jsonl.gz`;
        const prior = before[threadId];
        // A growing chat goes straight to gzip. Only a possible match needs a hash first.
        if (previous && prior?.rows === rows) {
          const check = await exportChat(source, threadId);
          if (check.sha === prior.sha) {
            try {
              linkSync(join(previous, "chats", prior.file), join(chats, file));
              index[threadId] = { file, sha: check.sha, rows: check.rows };
            } catch {
              /* write it again */
            }
          }
        }
        if (!index[threadId]) {
          const chat = await exportChat(source, threadId, join(chats, file));
          summary.addedBytes += chat.addedBytes;
          index[threadId] = { file, sha: chat.sha, rows: chat.rows };
        }
        summary.chats++;
        summary.rows += index[threadId].rows;
        if (pauseMs) await sleep(pauseMs);
      }
    } finally {
      source.close();
    }
    writeFileSync(join(chats, CHAT_INDEX), JSON.stringify(index));
  }

  copyTree(join(dataDir, "workspaces"), join(target, "bots"), previous && join(previous, "bots"), false, (rel) => {
    summary.files++;
    const [, ...inside] = rel.split(/[\\/]/);
    if (inside.join("/") === "MEMORY.md" || inside[0] === "memory") summary.memoryFiles++;
  });
  copyTree(join(dataDir, "attachments"), join(target, "attachments"), previous && join(previous, "attachments"), true, () => summary.attachments++);
  return summary;
}

async function prune(dir: string, maxBytes: number, now: number): Promise<void> {
  const all = listBackups(dir);
  const entries = all.filter((entry) => entry.summary.at <= now);
  const kept = keptBackups(entries.map((entry) => entry.summary.at));
  const gone = new Set(entries.filter((_, index) => !kept.has(index)));
  for (const entry of gone) await remove(entry.path);
  const newest = entries[0]!.summary;
  // a copy that holds more than the newest one may be the last from before a loss
  const spare = entries.filter(({ summary }, index) => index > 1 && kept.has(index) &&
    summary.rows <= newest.rows && summary.bots <= newest.bots && summary.files <= newest.files);
  while (spare.length && backupBytes(all.filter((entry) => !gone.has(entry))) > maxBytes) {
    const oldest = spare.pop()!;
    await remove(oldest.path);
    gone.add(oldest);
  }
}

export function runBackupWorker(options: BackupOptions): { done: Promise<BackupSummary | null>; stop: () => Promise<number> } {
  const source = new URL("./backup-worker.ts", import.meta.url);
  const entry = existsSync(source) ? source : new URL("./backup-worker.js", import.meta.url);
  const worker = new Worker(entry, { workerData: options, execArgv: entry.pathname.endsWith(".ts") ? ["--experimental-strip-types"] : [] });
  const done = new Promise<BackupSummary | null>((resolve, reject) => {
    worker.once("message", (reply: { summary?: BackupSummary | null; error?: string }) => {
      if (reply.error === undefined) resolve(reply.summary ?? null);
      else reject(new Error(reply.error));
    });
    worker.once("error", (error) => reject(new Error(backupFailure(error))));
    worker.once("exit", () => reject(new Error("the backup stopped before it finished")));
  });
  return { done, stop: () => worker.terminate() };
}

/** Soon after start, then daily, at a moment without a turn if one comes within 15 minutes, always in a worker. */
export function startBackups(options: { dataDir: string; syncFolders: () => string[]; idle: () => boolean; log: (line: string) => void }) {
  let waits = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const later = (ms: number) => {
    timer = setTimeout(tick, ms);
    timer.unref();
  };
  const backup = async () => {
    const { dir, maxBytes } = backupSettings(options.dataDir);
    try {
      const summary = await runBackupWorker({ dataDir: options.dataDir, dir, maxBytes, syncFolders: options.syncFolders(), minAgeMs: DAY_MS }).done;
      if (summary) options.log(`backup: saved ${summary.chats} chats and ${summary.bots} bots in ${dir} (+${(summary.addedBytes / 1024 ** 2).toFixed(1)} MB)`);
    } catch (error) {
      options.log(`backup: failed, ${backupFailure(error)}. Earlier backups are kept.`);
    }
  };
  function tick() {
    if (!options.idle() && waits++ < BUSY_RETRIES) return later(BUSY_RETRY_MS);
    waits = 0;
    void backup().then(() => later(CHECK_MS));
  }
  later(FIRST_DELAY_MS);
  return {
    stop: () => clearTimeout(timer),
  };
}
