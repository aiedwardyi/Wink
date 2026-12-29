// What of a bot's linked files may leave this PC for a group, and the copy that
// does: taken when the bot answered, a page with its own files inside it.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { open, rm, writeFile, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { SHARE_ENV, Worker } from "node:worker_threads";
import { crc32 } from "node:zlib";

import { fileText } from "../shared/file-text.ts";
import { safeImageMetadata } from "../shared/image-metadata.ts";
import { holdsRealKey } from "../shared/redact.ts";
import { sniffImageMime } from "./attachments.ts";
import { isBackup } from "./backup.ts";
import { backupSettings, DATA_DIR } from "./config.ts";
import type { InstanceConfigMap } from "./contracts.ts";
import { linkPaths, pageBase, SHARED_PAGE_MAX } from "./linked-files.ts";
import { selfContained, sitePages } from "./page-files.ts";
import { PICKS_FILE } from "./picks.ts";
import { PROFILE_SYNC_FORMAT, PROFILE_SYNC_WORKSPACE_FILE } from "./profile-sync.ts";
import { DOCUMENT_MAX_BYTES, roomFileCheck } from "./rooms/files.ts";
import { roomFilesFolder } from "./rooms/files-folder.ts";
import { contentTells, holdsKeyBlock, holdsToken, KEY_TAIL, original, secretInZip, secretName, type Reader, type ZipFile } from "./secret-files.ts";
import { signInFolders } from "./sign-in-folders.ts";
import { IMPORT_FILE, workspaceDir } from "./workspace.ts";

export interface LinkSource {
  botId: string;
  /** The folders the owner's own link to this bot's files opens. */
  roots: readonly string[];
  instances?: InstanceConfigMap;
}

export interface StagedLink {
  href: string;
  name: string;
  path: string;
  bytes: number;
  /** The same bytes under the same name take one place in a room, however often they are linked. */
  uploadId: string;
}

export interface StagedLinks {
  links: StagedLink[];
  done(): Promise<void>;
}

const SYNCED = /^(workspace\.json|changes|assets|devices|board|(memory|threads)(-v2)?( \(\d+\))?)$/i;
const OWN_NOTES = new Set(["memory.md", "memory", "memory-history", IMPORT_FILE, PICKS_FILE]);
const memoryCopy = (name: string) => original(name) === "memory.md";
/** By the first part of a path in the bot's folder. */
const ownNote = (name: string) => OWN_NOTES.has(name.toLowerCase()) || memoryCopy(name);

/** What of a bot's may leave: a file by its real path, and whether a zip's list shows the bot's own notes. */
interface Guard {
  may(real: string): boolean;
  notes(files: ZipFile[]): boolean;
}

function inside(root: string, path: string): boolean {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
}

function syncFolder(dir: string): boolean {
  try {
    return JSON.parse(readFileSync(join(dir, PROFILE_SYNC_WORKSPACE_FILE), "utf8")).format === PROFILE_SYNC_FORMAT;
  } catch {
    return false;
  }
}

/** Wink's data by its own marks, up to `top`, so a moved backup, a copied data folder or an old sync folder still counts. */
function winkFolder(path: string, top?: string): boolean {
  for (let child = path, dir = dirname(path); dir !== child && (!top || inside(top, dir)); child = dir, dir = dirname(dir)) {
    if (isBackup(dir) || ["messages.db", "bots.json"].every((name) => existsSync(join(dir, name)))) return true;
    if (SYNCED.test(basename(child)) && syncFolder(dir)) return true;
  }
  return false;
}

/** A project may have a MEMORY.md or a memory folder of its own, so the names count only under the bot's folder name or beside a file as the bot's folder holds it. */
function notesInZip(own: string, files: ZipFile[]): boolean {
  const same = (parts: string[], { size, crc }: ZipFile) => {
    try {
      const path = join(own, ...parts);
      const info = lstatSync(path);
      return size > 0 && info.isFile() && info.size === size && crc32(readFileSync(path)) === crc;
    } catch {
      return false;
    }
  };
  const packed = files.map((file) => ({ file, parts: file.name.split(/[\\/]/).filter((part) => part && part !== ".") }));
  const tops = new Set<string>();
  for (const { file, parts } of packed) {
    // a zip made inside one of the note folders
    if (same(["memory", ...parts], file) || same(["memory-history", ...parts], file)) return true;
    for (const [at, part] of parts.entries()) {
      if (!ownNote(part)) continue;
      if (parts[at - 1]?.toLowerCase() === basename(own).toLowerCase() || (memoryCopy(part) && same(["MEMORY.md"], file))) return true;
      tops.add(parts.slice(0, at).join("/"));
    }
  }
  return [...tops].some((top) => {
    const depth = top ? top.split("/").length : 0;
    return packed.some(({ file, parts }) => parts.slice(0, depth).join("/") === top && same(parts.slice(depth), file));
  });
}

/** Says whether a real path may be shared: in the bot's own folders, and nothing of Wink's or of a sign-in. */
function shareGuard({ botId, roots, instances }: LinkSource): Guard {
  // Without an id, workspaceDir is the folder that holds every bot's notes.
  if (!botId) return { may: () => false, notes: () => true };
  const real = (path: string) => realpathSync.native(path);
  const held = (paths: readonly string[]) => paths.filter((path) => !/^[\\/]{2}/.test(path) && existsSync(path)).map(real);
  const data = real(DATA_DIR);
  const own = join(data, relative(DATA_DIR, workspaceDir(botId)));
  const open = held(roots);
  const home = real(homedir());
  const kept = held([roomFilesFolder().path, backupSettings(DATA_DIR).dir, join(homedir(), ".openmausbot-companion"), ...signInFolders(instances)]);
  const appData = held(process.env.OMB_USER_DATA ? [process.env.OMB_USER_DATA] : []);
  const may = (path: string) => {
    if (secretName(path) || kept.some((root) => inside(root, path))) return false;
    // Start fresh renames the data folder to <data>-backup-<stamp> beside it.
    if (relative(dirname(data), path).toLowerCase().startsWith(`${basename(data)}-backup-`.toLowerCase())) return false;
    // Every bot's folder lies in Wink's data folder, so only what is below it counts.
    if (inside(own, path)) return !winkFolder(path, own) && !appData.some((root) => inside(own, root) && inside(root, path)) && !ownNote(relative(own, path).split(sep)[0]!) && !relative(own, path).startsWith(".");
    if (inside(data, path) || winkFolder(path) || appData.some((root) => inside(root, path))) return false;
    // A bot's folder may be a whole home, whose dot folders and AppData stay private.
    return open.some((root) => root !== path && inside(root, path)
      && !(inside(root, home) && relative(root, path).split(sep).some((part) => part.startsWith(".") || part.toLowerCase() === "appdata")));
  };
  return { may, notes: (files) => notesInZip(own, files) };
}

const readAt = (handle: FileHandle): Reader => async (at, length) => {
  const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, at);
  return buffer.subarray(0, bytesRead);
};

/** Reads one shareable file through `take`; throws on anything that must stay here. `taken` reads back what `take` kept, as the file itself may change. */
async function readShared(path: string, guard: Guard, max: number, take: (chunk: Buffer) => Promise<unknown> | void, taken: Reader): Promise<string> {
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path) || (process.platform === "win32" && path.includes(":", 2)) || secretName(path)) throw new Error("not shared");
  const real = realpathSync.native(path);
  if (!guard.may(real)) throw new Error("not shared");
  const info = lstatSync(real, { bigint: true });
  // A second hard link may be a file from outside the bot's folders.
  if (!info.isFile() || info.nlink !== 1n || !info.size || info.size > max) throw new Error("not shared");
  const handle = await open(real, "r");
  try {
    const same = async () => {
      const now = await handle.stat({ bigint: true });
      return now.dev === info.dev && now.ino === info.ino && now.nlink === 1n && now.size === info.size && now.mtimeNs === info.mtimeNs && realpathSync.native(path) === real;
    };
    if (!(await same())) throw new Error("the file changed");
    const look = [path, real].some(contentTells);
    const small = info.size <= 1024n * 1024n;
    if (look && !small) throw new Error("not shared");
    const body: Buffer[] = [];
    let tail = "";
    let size = 0;
    for await (const chunk of handle.createReadStream({ start: 0, autoClose: false }) as AsyncIterable<Buffer>) {
      const text = tail + chunk.toString("latin1");
      if (holdsKeyBlock(text)) throw new Error("not shared");
      tail = text.slice(-KEY_TAIL);
      if (small) body.push(chunk);
      await take(chunk);
      size += chunk.length;
    }
    // Also a file as PowerShell writes it, and the words kept inside a picture, plain or packed.
    const whole = Buffer.concat(body), text = fileText(whole);
    let packedKey = false;
    safeImageMetadata(whole, sniffImageMime(whole) ?? "", (words) => {
      packedKey ||= holdsRealKey(words);
      return packedKey ? "" : words;
    });
    if (holdsKeyBlock(tail + "\n") || holdsKeyBlock(text) || (look && holdsToken(text)) || holdsRealKey(text) || packedKey) throw new Error("not shared");
    if ((await taken(0, 4)).toString("latin1") === "PK\x03\x04") {
      const secret = await secretInZip(taken, size, guard.notes).catch((error) => {
        if (/\.zip$/i.test(real)) throw error;
        return undefined; // a damaged Office document has no list either
      });
      if (secret) throw new Error("not shared");
    }
    if (!(await same())) throw new Error("the file changed");
    return real;
  } finally {
    await handle.close();
  }
}

async function readWhole(path: string, guard: Guard): Promise<{ real: string; bytes: Buffer }> {
  const chunks: Buffer[] = [];
  const real = await readShared(path, guard, SHARED_PAGE_MAX, (chunk) => void chunks.push(chunk), async (at, length) => Buffer.concat(chunks).subarray(at, at + length));
  return { real, bytes: Buffer.concat(chunks) };
}

/** The page with its own files inside it, or as it is when they don't fit, and the pages it links to behind it. */
async function wholePage(path: string, guard: Guard): Promise<Buffer | null> {
  if (lstatSync(realpathSync.native(path)).size > SHARED_PAGE_MAX) return null;
  const { real, bytes } = await readWhole(path, guard);
  const { base } = pageBase(real);
  const held = (file: string) => inside(base, file) && !relative(base, file).split(sep).some((part) => part.startsWith(".") && part !== ".pnpm") && guard.may(file);
  const html = bytes.toString("utf8");
  const read = (file: string) => readWhole(file, { ...guard, may: held });
  const page = await selfContained(html, real, read).then((whole) => Buffer.from(whole), () => bytes);
  return Buffer.concat([page, await sitePages(html, real, page.length, read)]);
}

async function stage(path: string, to: string, guard: Guard): Promise<Omit<StagedLink, "href">> {
  const name = basename(path);
  const hash = createHash("sha256");
  const check = roomFileCheck();
  let bytes = 0;
  const add = (chunk: Buffer) => {
    hash.update(chunk);
    check.add(chunk);
    bytes += chunk.length;
  };
  const page = /\.html?$/i.test(name) ? await wholePage(path, guard) : null;
  if (page) {
    add(page);
    await writeFile(to, page, { mode: 0o600 });
  } else {
    const copy = await open(to, "wx+", 0o600);
    try {
      await readShared(path, guard, DOCUMENT_MAX_BYTES, (chunk) => {
        add(chunk);
        return copy.appendFile(chunk);
      }, readAt(copy));
    } finally {
      await copy.close();
    }
  }
  const refused = check.refusal();
  if (refused) throw new Error(refused);
  return { name, path: to, bytes, uploadId: createHash("sha256").update(`${name}\n${hash.digest("hex")}`).digest("hex") };
}

/** The worker's part of stageLinks. `dir` was made as the bot answered: a file changed since is no longer what it linked. */
export async function copyLinks(text: string, source: LinkSource, dir: string): Promise<StagedLink[]> {
  const links: StagedLink[] = [];
  const paths = [...linkPaths(text, source.roots)];
  if (!paths.length) return links;
  const made = lstatSync(dir, { bigint: true });
  // Some drives keep no creation time; the folder is still empty, so its change time is the same moment.
  const at = made.birthtimeNs > 0n ? made.birthtimeNs : made.ctimeNs;
  const shared = shareGuard(source);
  // A network share stamps its files by its own clock.
  const guard: Guard = { ...shared, may: (real) => shared.may(real) && (/^[\\/]{2}/.test(real) || lstatSync(real, { bigint: true }).ctimeNs <= at) };
  for (const [href, candidates] of paths) {
    const path = candidates.find((candidate) => {
      try { return !/^[\\/]{2}/.test(candidate) && statSync(candidate).isFile(); } catch { return false; }
    });
    const staged = path && await stage(path, join(dir, String(links.length)), guard).catch(() => null);
    if (staged) links.push({ href, ...staged });
    else await rm(join(dir, String(links.length)), { force: true });
  }
  return links;
}

export type LinkJob = { id: number; text: string; copy?: { source: LinkSource; dir: string } };
export type LinkJobDone = { id: number; value: string[] | StagedLink[] } | { id: number; error: string };

type Waiting = { resolve(value: LinkJobDone & { value: unknown }): void; reject(error: Error): void };
let reader: { worker: Worker; jobs: Map<number, Waiting> } | undefined;
let lastJob = 0;

/** Stays up once started: a new thread takes long enough to load for a file to change before it is copied. */
function linkReader() {
  if (reader) return reader;
  const source = new URL("./shared-files-worker.ts", import.meta.url);
  const entry = existsSync(source) ? source : new URL("./shared-files-worker.js", import.meta.url);
  const worker = new Worker(entry, { env: SHARE_ENV, execArgv: entry === source ? ["--experimental-strip-types"] : [] });
  const jobs = new Map<number, Waiting>();
  const started = { worker, jobs };
  const stopped = (error: Error) => {
    if (reader === started) reader = undefined;
    for (const job of jobs.values()) job.reject(error);
    jobs.clear();
  };
  worker.on("message", (done: LinkJobDone) => {
    const job = jobs.get(done.id);
    jobs.delete(done.id);
    if ("error" in done) job?.reject(new Error(done.error));
    else job?.resolve(done);
  });
  worker.once("error", stopped);
  worker.once("exit", () => stopped(new Error("the link reader stopped")));
  worker.unref();
  return reader = started;
}

/** Call as a turn starts, so its answer finds the reader up. */
export const warmLinks = () => void linkReader();

function work<T>(job: Omit<LinkJob, "id">): Promise<T> {
  const { worker, jobs } = linkReader();
  const id = ++lastJob;
  return new Promise((resolve, reject) => {
    jobs.set(id, { resolve: (done) => resolve(done.value as T), reject });
    worker.postMessage({ id, ...job } satisfies LinkJob);
  });
}

export const linksIn = async (text: string) => new Set(await work<string[]>({ text }));

const COPIES = join(DATA_DIR, "link-copies");

/** Copies a quit or a crash left before they were all in their room. */
export function clearLinkCopies(): void {
  try {
    rmSync(COPIES, { recursive: true, force: true });
  } catch (error) {
    console.warn("room links: copies not cleared", error);
  }
}

/** The quit: the reader has ended before `save` runs, so no copy comes after the last are cleared. A copy it was at is never told, as at any exit. */
export async function endLinkCopies(save: () => void): Promise<void> {
  const worker = reader?.worker;
  worker?.removeAllListeners("exit");
  await worker?.terminate();
  save();
  clearLinkCopies();
}

/** Every link to a file is written with one of these, so a plain answer needs no worker. */
export const mayLink = (text: string) => /[\]<]/.test(text);

/** Copies of the files `text` links, as they are at this call. What may not be shared, or changed before it was copied, is simply missing. */
export async function stageLinks(text: string, source: LinkSource): Promise<StagedLinks> {
  if (!mayLink(text)) return { links: [], done: async () => {} };
  mkdirSync(COPIES, { recursive: true });
  const dir = mkdtempSync(join(COPIES, "answer-"));
  const done = () => rm(dir, { recursive: true, force: true });
  try {
    return { links: await work<StagedLink[]>({ text, copy: { source, dir } }), done };
  } catch (error) {
    await done();
    throw error;
  }
}
