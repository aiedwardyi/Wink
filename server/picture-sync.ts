// Chat pictures stay out of the thread JSON. Each PC copies a local attachment
// into <sync folder>/pictures/<name> once, and pulls that file back only when
// /api/attachments misses. The ledger is local, so a PC deletes only what it wrote.
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, unlinkSync, watch, type FSWatcher, type Stats } from "node:fs";
import { lstat, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";

import { safeImageMetadata } from "../shared/image-metadata.ts";
import { attachmentPictureName, markdownPictureTargets, PICTURE_NAME, savedPictureName } from "../shared/markdown-pictures.ts";
import { steadyNow } from "../shared/steady-time.ts";
import { isSentByPerson } from "../shared/open-question.ts";
import { isShownMessage } from "../src/lib/shown-message.ts";
import { IMAGE_MAX_BYTES, sniffImageMime } from "./attachments.ts";
import { writeFileAtomic } from "./atomic.ts";
import { readMessage } from "./message-db.ts";
import { PROFILE_SYNC_ASSETS_DIR, validateSyncFolder } from "./profile-sync.ts";

export const PICTURES_DIR = "pictures";
export const PICTURE_MAX_BYTES = IMAGE_MAX_BYTES;
export const PICTURE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const LEDGER_FILE = "picture-sync.json";
const ATTACHED_IMAGE = /<attached-image\s+path="([^"]*)"(?:\s+[a-z]+="[^"]*")*\s*\/?>/g;
const ATTACHED_FILE = /<attached-file\s[^>]*>/g;
const FILE_NAME = /\s(?:path|preview)="(?:[^"]*[\\/])?([^"\\/]+)"/g;

export interface PictureMessage {
  id?: string;
  role?: string;
  kind?: string;
  summarized?: boolean;
  roomEcho?: unknown;
  pictures?: Record<string, string>;
  image?: string;
  text?: string;
  at: number;
}

function syncRoot(folder: string): string | null {
  try {
    return validateSyncFolder(folder);
  } catch {
    return null;
  }
}

function ledgerPath(dataDir: string): string {
  return join(dataDir, LEDGER_FILE);
}

const ledgerFileSchema = z.record(z.string(), z.unknown());
const pendingSchema = z.object({
  mirror: z.string(),
  threadId: z.string(),
  rowId: z.string(),
  name: z.string().regex(PICTURE_NAME),
});
type PendingPicture = z.infer<typeof pendingSchema>;
const nestedLedgerSchema = z.object({
  pictures: z.record(z.string(), z.unknown()),
  scanned: z.array(z.string()).optional(),
  pending: z.record(z.string(), z.unknown()).optional(),
}).strict();
const writtenAtSchema = z.number().int().positive().safe();
const THREAD_KEY = /^[A-Za-z0-9_-]{1,96}$/;
const mirrorKey = (folder: string) => createHash("sha256").update(folder).digest("hex").slice(0, 32);
const pendingKey = ({ mirror, threadId, rowId, name }: PendingPicture) => JSON.stringify([mirror, threadId, rowId, name]);

interface PictureLedger {
  pictures: Map<string, number>;
  scanned: Set<string>;
  pending: Map<string, PendingPicture>;
}

function emptyLedger(): PictureLedger {
  return { pictures: new Map(), scanned: new Set(), pending: new Map() };
}

function loadLedger(dataDir: string): PictureLedger {
  const ledger = emptyLedger();
  try {
    const raw = ledgerFileSchema.parse(JSON.parse(readFileSync(ledgerPath(dataDir), "utf8")));
    const nested = nestedLedgerSchema.safeParse(raw);
    const pictureMap = nested.success ? nested.data.pictures : raw;
    for (const [name, at] of Object.entries(pictureMap)) {
      const writtenAt = writtenAtSchema.safeParse(at);
      if (PICTURE_NAME.test(name.split(":").at(-1)!) && writtenAt.success) ledger.pictures.set(name, writtenAt.data);
    }
    if (!nested.success) return ledger;
    for (const id of nested.data.scanned ?? []) {
      if (THREAD_KEY.test(id.split(":").at(-1)!)) ledger.scanned.add(id);
    }
    for (const candidate of Object.values(nested.data.pending ?? {})) {
      const pending = pendingSchema.safeParse(candidate);
      if (pending.success && THREAD_KEY.test(pending.data.threadId)) ledger.pending.set(pendingKey(pending.data), pending.data);
    }
  } catch {
    // missing or unreadable ledger
  }
  return ledger;
}

function saveLedger(dataDir: string, ledger: PictureLedger): void {
  mkdirSync(dataDir, { recursive: true });
  const body = {
    pictures: Object.fromEntries(ledger.pictures),
    scanned: [...ledger.scanned],
    pending: Object.fromEntries(ledger.pending),
  };
  writeFileAtomic(ledgerPath(dataDir), `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
}

function unescapeAttr(raw: string): string {
  return raw.replaceAll("&quot;", "\"").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

function fileInDir(root: string, candidate: string, name: string): { path: string; size: number } | null {
  // a network path would make realpathSync open the share
  if (/^[\\/]{2}/.test(candidate)) return null;
  try {
    const real = realpathSync(candidate);
    const stat = statSync(real);
    if (!stat.isFile() || relative(root, real) !== name) return null;
    return { path: real, size: stat.size };
  } catch {
    return null;
  }
}

function picturesDir(root: string): string | null {
  const dir = join(root, PICTURES_DIR);
  mkdirSync(dir, { recursive: true });
  try {
    const real = realpathSync(dir);
    const rel = relative(root, real);
    // A link named pictures must not land in the profile assets directory.
    if (rel === PROFILE_SYNC_ASSETS_DIR || rel !== PICTURES_DIR) return null;
    return real;
  } catch {
    return null;
  }
}

/** A picture never changes under its name, so a shorter file is what a killed copy left. */
function isShort(there: Stats | undefined, size: number): boolean {
  return !there || (there.isFile() && there.size < size);
}

function lacks(dest: string, size: number): boolean {
  return isShort(statSync(dest, { throwIfNoEntry: false }), size);
}

/** Whether a picture's bytes run to its own end; a type nothing here knows counts as whole. */
export function wholePicture(bytes: Buffer): boolean {
  const mime = sniffImageMime(bytes);
  if (mime !== "image/png") return !mime || safeImageMetadata(bytes, mime, (text) => text);
  for (let at = 8; at + 12 <= bytes.length;) {
    const type = bytes.toString("latin1", at + 4, at + 8);
    at += 12 + bytes.readUInt32BE(at);
    if (type === "IEND") return at <= bytes.length;
  }
  return false;
}

// A whole file another PC already published is left alone, ledger included.
function copyOnce(source: string, dest: string): boolean {
  if (!lacks(dest, statSync(source).size)) return false;
  writeFileAtomic(dest, readFileSync(source), { mode: 0o600 });
  return true;
}

/** A new reply carries a snapshot. For history, only already-immutable URLs qualify. */
function replyPictures(message: PictureMessage): Set<string> {
  const names = new Set<string>();
  if (message.role !== "bot" || message.kind !== "text" || !isShownMessage(message) || !message.text?.includes("[")) return names;
  if (!message.pictures && !message.text.includes("/api/attachments/")) return names;
  for (const { href } of markdownPictureTargets(message.text)) {
    const name = savedPictureName(message.pictures, href) ?? attachmentPictureName(href);
    if (name) names.add(name);
  }
  return names;
}

/** The names of pictures the person sent to a bot that opens them as files. */
function filePictures(message: PictureMessage): string[] {
  if (!isSentByPerson({ role: "", kind: "", ...message })) return [];
  return [...(message.text ?? "").matchAll(ATTACHED_FILE)]
    .flatMap(([tag]) => [...tag.matchAll(FILE_NAME)].map((match) => match[1]!))
    .filter((name) => PICTURE_NAME.test(name));
}

/** A name with no source still belongs to the row and can become available on a later pass. */
function localPictures(message: PictureMessage, attachmentsRoot: string): Map<string, string | undefined> {
  const found = new Map<string, string | undefined>();
  if (!isShownMessage(message)) return found;
  const consider = (name: string, candidate: string, checked = false) => {
    if (!PICTURE_NAME.test(name) || found.get(name)) return;
    found.set(name, undefined);
    const file = fileInDir(attachmentsRoot, candidate, name);
    if (!file || file.size === 0 || file.size > PICTURE_MAX_BYTES) return;
    if (checked) {
      const header = Buffer.alloc(12);
      try {
        const fd = openSync(file.path, "r");
        try {
          if (!sniffImageMime(header.subarray(0, readSync(fd, header, 0, header.length, 0)))) return;
        } finally {
          closeSync(fd);
        }
      } catch {
        return;
      }
    }
    found.set(name, file.path);
  };
  if (message.image) consider(message.image, join(attachmentsRoot, message.image));
  for (const match of (message.text ?? "").matchAll(ATTACHED_IMAGE)) {
    const path = unescapeAttr(match[1] ?? "");
    const name = path.split(/[\\/]/).pop() ?? "";
    if (path) consider(name, path);
  }
  for (const name of [...replyPictures(message), ...filePictures(message)]) consider(name, join(attachmentsRoot, name), true);
  return found;
}

export function hasThreadPictures(message: PictureMessage): boolean {
  return isShownMessage(message) && Boolean(message.image || message.pictures
    || message.text?.includes("<attached-image") || message.text?.includes("/api/attachments/") || filePictures(message).length);
}

type Copied = "copied" | "kept" | "failed";

function tryCopy(root: string, name: string, source: string): Copied {
  try {
    const dir = picturesDir(root);
    if (!dir) return "failed";
    const dest = join(dir, name);
    if (relative(dir, dest) !== name) return "failed";
    return copyOnce(source, dest) ? "copied" : "kept";
  } catch (error) {
    console.warn("picture sync: skipped", name, error);
    return "failed";
  }
}

/** localPictures' checks for a picture sent as a file, off the thread that serves the app. A link is no file here. */
async function sentPicture(attachmentsRoot: string, name: string): Promise<{ path: string; size: number } | null> {
  const path = join(attachmentsRoot, name);
  try {
    const there = await lstat(path);
    if (!there.isFile() || there.size === 0 || there.size > PICTURE_MAX_BYTES) return null;
    const file = await open(path, "r");
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(12));
      return sniffImageMime(buffer.subarray(0, bytesRead)) ? { path, size: there.size } : null;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

/** A copy off the thread that serves the app, put in place if it is still wanted by then. What a quit cuts short lies under one name, and the next start writes over it. */
async function copyAside(source: string, dest: string, wanted: () => boolean): Promise<void> {
  const temp = `${dest}.tmp`;
  try {
    await writeFile(temp, await readFile(source), { mode: 0o600, flush: true });
    if (wanted()) await rename(temp, dest);
  } finally {
    await rm(temp, { force: true });
  }
}

/** Deletes this PC's pictures once they are 30 days old. Other PCs' files are not in the ledger. */
export function pruneSyncedPictures(folder: string, dataDir: string, now = steadyNow()): void {
  const ledger = loadLedger(dataDir);
  if (!ledger.pictures.size) return;
  const root = syncRoot(folder);
  if (!root) return;
  let pictures: string | null = null;
  try {
    const real = realpathSync(join(root, PICTURES_DIR));
    const rel = relative(root, real);
    if (rel === PROFILE_SYNC_ASSETS_DIR || rel !== PICTURES_DIR) return;
    pictures = real;
  } catch {
    pictures = null;
  }
  const mirror = mirrorKey(root);
  let changed = false;
  for (const [key, at] of ledger.pictures) {
    const [scope, scopedName] = key.split(":");
    if (scopedName && scope !== mirror) continue;
    const name = scopedName ?? scope!;
    if (now - at < PICTURE_MAX_AGE_MS) continue;
    if (pictures) {
      const dest = join(pictures, name);
      if (relative(pictures, dest) !== name) continue;
      try {
        unlinkSync(dest);
      } catch (error) {
        // a locked file keeps its entry so the next prune retries it
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) continue;
      }
    }
    ledger.pictures.delete(key);
    changed = true;
  }
  if (changed) saveLedger(dataDir, ledger);
}

function attachmentRoot(dataDir: string): string | undefined {
  try {
    const root = realpathSync(join(dataDir, "attachments"));
    if (statSync(root).isDirectory()) return root;
  } catch {
    return undefined;
  }
}

function recordCopy(ledger: PictureLedger, root: string, mirror: string, name: string, source: string, now: number): boolean {
  return noteCopy(ledger, mirror, name, tryCopy(root, name, source), now);
}

function noteCopy(ledger: PictureLedger, mirror: string, name: string, result: Copied, now: number): boolean {
  if (result === "failed") return false;
  const key = `${mirror}:${name}`;
  if (result === "copied" || ledger.pictures.has(key) || ledger.pictures.has(name)) {
    ledger.pictures.delete(name);
    ledger.pictures.set(key, now);
  }
  return true;
}

function publishRows(
  root: string, mirror: string, attachmentsRoot: string, ledger: PictureLedger,
  threadId: string, messages: readonly PictureMessage[], now: number, copied = new Set<string>(),
): void {
  for (const message of messages) {
    if (now - message.at >= PICTURE_MAX_AGE_MS) continue;
    for (const [name, source] of localPictures(message, attachmentsRoot)) {
      if (!source) continue;
      const pending = message.id ? { mirror, threadId, rowId: message.id, name } : undefined;
      if (!copied.has(name) && recordCopy(ledger, root, mirror, name, source, now)) copied.add(name);
      if (!pending) continue;
      if (copied.has(name)) ledger.pending.delete(pendingKey(pending));
      else ledger.pending.set(pendingKey(pending), pending);
    }
  }
}

/** Copies local attachment pictures referenced by a synced chat. The thread file is not touched. */
export function publishThreadPictures(input: {
  folder: string;
  dataDir: string;
  threadId: string;
  messages: readonly PictureMessage[];
  now?: number;
}): boolean {
  const now = input.now ?? steadyNow();
  const root = syncRoot(input.folder);
  if (!root) return false;
  if (!input.messages.some(hasThreadPictures)) return true;
  const attachmentsRoot = attachmentRoot(input.dataDir);
  if (!attachmentsRoot) return false;
  pruneSyncedPictures(input.folder, input.dataDir, now);
  const ledger = loadLedger(input.dataDir);
  publishRows(root, mirrorKey(root), attachmentsRoot, ledger, input.threadId, input.messages, now);
  saveLedger(input.dataDir, ledger);
  return true;
}

export function dropPendingThreadPictures(dataDir: string, threadId: string): void {
  const ledger = loadLedger(dataDir);
  let changed = false;
  for (const [key, pending] of ledger.pending) {
    if (pending.threadId === threadId) changed = ledger.pending.delete(key) || changed;
  }
  for (const key of ledger.scanned) {
    if (key.split(":").at(-1) === threadId) changed = ledger.scanned.delete(key) || changed;
  }
  if (changed) saveLedger(dataDir, ledger);
}

const mended = new Set<string>();

/** Once a run: older versions left short files, and forgot which. */
function mendShortPictures(root: string, mirror: string, attachmentsRoot: string, ledger: PictureLedger, now: number): boolean {
  const key = `${mirror}:${attachmentsRoot}`;
  if (mended.has(key)) return false;
  let changed = false;
  try {
    const dir = statSync(join(root, PICTURES_DIR), { throwIfNoEntry: false })?.isDirectory() && picturesDir(root);
    if (!dir) return false;
    for (const name of readdirSync(dir)) {
      const file = PICTURE_NAME.test(name) && fileInDir(attachmentsRoot, join(attachmentsRoot, name), name);
      if (file && file.size <= PICTURE_MAX_BYTES && lacks(join(dir, name), file.size)) changed = recordCopy(ledger, root, mirror, name, file.path, now) || changed;
    }
    mended.add(key);
  } catch (error) {
    console.warn("picture sync: short files not checked", error);
  }
  return changed;
}

interface UnsyncedPictures {
  folder: string;
  dataDir: string;
  threadIds: readonly string[];
  messagesFor(threadId: string, since: number): readonly PictureMessage[] | AsyncIterable<readonly PictureMessage[]>;
  /** The ids of the person's lines with files, newer than `since`. */
  sentFiles(threadId: string, since: number): Promise<readonly string[]>;
  rowFor(threadId: string, rowId: string): PictureMessage | null | undefined;
  /** Whether the chat still syncs to this folder. Asked again after every wait. */
  syncs(threadId: string): boolean;
  now?: number;
}

/** One more look at chats noted by a version that passed over pictures sent as files. The longest have several hundred thousand lines: a worker finds the rows, and the pictures are copied off this thread. */
async function lookBack(input: UnsyncedPictures, root: string, attachmentsRoot: string, threadIds: string[], now: number): Promise<void> {
  const mirror = mirrorKey(root);
  const looked: string[] = [];
  const failed: PendingPicture[] = [];
  // false when sync ended on the way: the older note stays, so a later pass looks again
  const sendFiles = async (threadId: string): Promise<boolean> => {
    if (!input.syncs(threadId)) return false;
    const found = new Map<string, { rowId: string; path: string; size: number }>();
    for (const rowId of await input.sentFiles(threadId, now - PICTURE_MAX_AGE_MS)) {
      await setImmediate();
      if (!input.syncs(threadId)) return false;
      const row = input.rowFor(threadId, rowId);
      for (const name of row && isShownMessage(row) ? filePictures(row) : []) {
        const file = found.has(name) ? null : await sentPicture(attachmentsRoot, name);
        if (file) found.set(name, { rowId, ...file });
      }
    }
    const dir = found.size && picturesDir(root);
    if (!dir) return !found.size;
    const lacking = new Set<string>();
    for (const [name, { size }] of found) {
      if (isShort(await stat(join(dir, name)).catch(() => undefined), size)) lacking.add(name);
    }
    // noted before the bytes are written, so a quit on the way leaves no picture this PC never deletes
    const ledger = loadLedger(input.dataDir);
    for (const name of found.keys()) noteCopy(ledger, mirror, name, lacking.has(name) ? "copied" : "kept", now);
    saveLedger(input.dataDir, ledger);
    for (const name of lacking) {
      const { rowId, path } = found.get(name)!;
      const wanted = () => input.syncs(threadId) && Boolean(input.rowFor(threadId, rowId));
      if (!wanted()) continue;
      try {
        await copyAside(path, join(dir, name), wanted);
      } catch (error) {
        console.warn("picture sync: skipped", name, error);
        failed.push({ mirror, threadId, rowId, name });
      }
    }
    return input.syncs(threadId);
  };
  for (const threadId of threadIds) {
    try {
      if (await sendFiles(threadId)) looked.push(threadId);
    } catch (error) {
      console.warn("picture sync: skipped thread", threadId, error);
    }
  }
  if (!looked.length && !failed.length) return;
  const ledger = loadLedger(input.dataDir);
  for (const threadId of looked) {
    // a chat deleted meanwhile has no note left
    if (ledger.scanned.delete(`${mirror}:${threadId}`)) ledger.scanned.add(`${mirror}:files:${threadId}`);
  }
  for (const pending of failed) ledger.pending.set(pendingKey(pending), pending);
  saveLedger(input.dataDir, ledger);
}

/** A send or a deletion can change the ledger between pages. Never keep it across a read. */
async function publishPages(dataDir: string, root: string, attachmentsRoot: string, threadId: string, pages: AsyncIterable<readonly PictureMessage[]>, now: number, syncs: () => boolean, rowFor: UnsyncedPictures["rowFor"], prune?: () => void) {
  const copied = new Set<string>();
  const mirror = mirrorKey(root);
  for await (const rows of pages) {
    if (!syncs()) return false;
    let ledger: PictureLedger | undefined;
    let since = performance.now();
    for (const row of rows) {
      if (performance.now() - since >= 6) {
        if (ledger) saveLedger(dataDir, ledger);
        await setImmediate();
        if (!syncs()) return false;
        ledger = undefined;
        since = performance.now();
      }
      // A sync edit can land at the page yield itself, even before the first slice.
      const current = row.id ? rowFor(threadId, row.id) : row;
      if (!current || !hasThreadPictures(current)) continue;
      prune?.();
      prune = undefined;
      ledger ??= loadLedger(dataDir);
      publishRows(root, mirror, attachmentsRoot, ledger, threadId, [current], now, copied);
    }
    if (ledger) saveLedger(dataDir, ledger);
  }
  return syncs();
}

export async function republishPictures(folder: string, dataDir: string, threadId: string, pages: (threadId: string, since: number) => AsyncIterable<readonly PictureMessage[]>, syncs: () => boolean) {
  const root = syncRoot(folder);
  const attachmentsRoot = attachmentRoot(dataDir);
  if (!root || !attachmentsRoot || !syncs()) return;
  const now = steadyNow();
  await publishPages(dataDir, root, attachmentsRoot, threadId, pages(threadId, now - PICTURE_MAX_AGE_MS), now, syncs, readMessage,
    () => pruneSyncedPictures(folder, dataDir, now));
}

const lookingBack = new Set<string>();

/** Backfills fresh immutable references and retries rows that still need a picture. */
export async function publishUnsyncedPictures(input: UnsyncedPictures): Promise<void> {
  const now = input.now ?? steadyNow();
  const root = syncRoot(input.folder);
  const attachmentsRoot = attachmentRoot(input.dataDir);
  if (!root || !attachmentsRoot) return;
  const mirror = mirrorKey(root);
  let ledger = loadLedger(input.dataDir);
  const threads = new Set(input.threadIds);
  let changed = mendShortPictures(root, mirror, attachmentsRoot, ledger, now);
  for (const [key, pending] of ledger.pending) {
    if (pending.mirror !== mirror) continue;
    const row = threads.has(pending.threadId) ? input.rowFor(pending.threadId, pending.rowId) : undefined;
    const pictures = row && now - row.at < PICTURE_MAX_AGE_MS ? localPictures(row, attachmentsRoot) : undefined;
    if (pictures?.has(pending.name)) {
      const source = pictures.get(pending.name);
      if (!source || !recordCopy(ledger, root, mirror, pending.name, source, now)) continue;
    }
    ledger.pending.delete(key);
    changed = true;
  }
  const older: string[] = [];
  for (const threadId of threads) {
    if (ledger.scanned.has(`${mirror}:${threadId}`)) {
      older.push(threadId);
      continue;
    }
    const key = `${mirror}:files:${threadId}`;
    if (!THREAD_KEY.test(threadId) || ledger.scanned.has(key)) continue;
    try {
      const rows = input.messagesFor(threadId, now - PICTURE_MAX_AGE_MS);
      if (Symbol.asyncIterator in rows) {
        const place = `${key}:${attachmentsRoot}`;
        if (lookingBack.has(place)) continue;
        if (changed) saveLedger(input.dataDir, ledger);
        changed = false;
        lookingBack.add(place);
        try {
          if (!await publishPages(input.dataDir, root, attachmentsRoot, threadId, rows, now, () => input.syncs(threadId), input.rowFor)) continue;
        } finally {
          lookingBack.delete(place);
          ledger = loadLedger(input.dataDir);
        }
      } else publishRows(root, mirror, attachmentsRoot, ledger, threadId, rows, now);
      ledger.scanned.add(key);
      changed = true;
    } catch (error) {
      console.warn("picture sync: skipped thread", threadId, error);
    }
  }
  if (changed) saveLedger(input.dataDir, ledger);
  const place = `${mirror}:${attachmentsRoot}`;
  if (lookingBack.has(place)) return;
  lookingBack.add(place);
  try {
    await lookBack(input, root, attachmentsRoot, older, now);
  } finally {
    lookingBack.delete(place);
  }
}

/** Copies one pictures/<name> into the local attachments folder. Looks up that name only. */
export function pullSyncedPicture(folder: string, attachmentsDir: string, name: string): boolean {
  if (!PICTURE_NAME.test(name)) return false;
  const root = syncRoot(folder);
  if (!root) return false;
  let source: string;
  let size: number;
  try {
    const pictures = realpathSync(join(root, PICTURES_DIR));
    if (relative(root, pictures) !== PICTURES_DIR) return false;
    source = realpathSync(join(pictures, name));
    if (relative(pictures, source) !== name) return false;
    const stat = statSync(source);
    if (!stat.isFile()) return false;
    size = stat.size;
  } catch {
    return false;
  }
  if (size === 0 || size > PICTURE_MAX_BYTES) return false;
  mkdirSync(attachmentsDir, { recursive: true, mode: 0o700 });
  let attachmentsRoot: string;
  try {
    attachmentsRoot = realpathSync(attachmentsDir);
  } catch {
    return false;
  }
  const dest = join(attachmentsRoot, name);
  if (relative(attachmentsRoot, dest) !== name) return false;
  try {
    if (!lacks(dest, size)) return true;
    const bytes = readFileSync(source);
    if (!wholePicture(bytes)) return false;
    writeFileAtomic(dest, bytes, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** Pictures the window asked for: copied in at once when the folder has them, else the moment they land there. */
export function pictureArrivals(attachmentsDir: string, landed: (name: string) => void) {
  const missing = new Set<string>();
  let folder: string | null = null;
  let watcher: FSWatcher | undefined;

  const stop = () => {
    watcher?.close();
    watcher = undefined;
  };
  const arrive = (name: string) => {
    if (!folder || !pullSyncedPicture(folder, attachmentsDir, name)) return;
    missing.delete(name);
    landed(name);
  };

  return {
    /** Watches the folder's pictures, and looks again for the missing ones whenever that watch had to begin anew. */
    follow(next: string | null): void {
      if (watcher && folder === next) return;
      stop();
      folder = next;
      const root = next && syncRoot(next);
      if (!root) return;
      try {
        const dir = picturesDir(root);
        if (!dir) return;
        watcher = watch(dir, { persistent: false }, (_event, name) => {
          // Windows names a deleted folder by its full path, over and over until the watch ends.
          if (!name || name === PICTURES_DIR || isAbsolute(name)) stop();
          else if (missing.has(name)) arrive(name);
        });
        watcher.on("error", stop);
      } catch (error) {
        console.warn("picture sync: cannot watch for pictures", error);
      }
      for (const name of [...missing]) arrive(name);
    },
    take(name: string): boolean {
      if (folder && pullSyncedPicture(folder, attachmentsDir, name)) return true;
      if (PICTURE_NAME.test(name)) missing.add(name);
      return false;
    },
  };
}
