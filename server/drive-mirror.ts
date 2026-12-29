import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsync, fsyncSync, ftruncateSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync, writeSync, type BigIntStats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate as yieldLoop, setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { DriveClientError, type DriveChange, type DriveClient, type DriveFile } from "./drive-client.ts";
import { driveOwnIdsSchema, type DriveOwnIds } from "./drive-own-ids.ts";
import { syncAvatarHash } from "./profile-sync.ts";
import { decodeThreadHead } from "./thread-sync-v2-engine.ts";
import { DRIVE_HEAD_COPY, SYNC_RELAY_FILE, THREAD_SYNC_V2_HEAD_BYTES } from "./thread-sync-v2.ts";

const ownerSchema = z.object({ issuer: z.literal("https://accounts.google.com"), sub: z.string().min(1) }).strict();
export type DriveOwner = z.infer<typeof ownerSchema>;
export type DrivePathRule = "own" | "once" | "peer" | "ignore" | "unknown";
export type DriveMirrorProblem = "binding" | "corrupt-table" | "missing-table" | "mirror-unavailable" | "unsafe-path" | "path-alias" | "split-root" | "invalid-remote" | "content-changed" | "busy";

export class DriveMirrorError extends Error {
  readonly problem: DriveMirrorProblem;
  constructor(problem: DriveMirrorProblem) {
    super(`Drive mirror stopped (${problem})`);
    this.name = "DriveMirrorError";
    this.problem = problem;
  }
}

function validPath(path: string): boolean {
  return !!path && path.split("/").every((part) => !!part && part !== "." && part !== ".."
    && !/[\\<>:"|?*]/.test(part) && [...part].every((char) => char.charCodeAt(0) >= 32) && !/[. ]$/.test(part)
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

const pathSchema = z.string().refine(validPath);
const entrySchema = z.object({ driveId: z.string().min(1), md5: z.string().regex(/^[a-f0-9]{32}$/), size: z.string().regex(/^\d+$/) }).strict();
const uploadSchema = z.tuple([pathSchema, entrySchema]);
const bindingSchema = z.object({ owner: ownerSchema, rootId: z.string().min(1).nullable(), mirrorPath: z.string().min(1), generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict();
const tableSchema = z.object({
  version: z.literal(1), binding: bindingSchema, files: z.record(pathSchema, entrySchema),
  syncedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), changeToken: z.string().min(1).optional(),
}).strict();
const kindsSchema = z.object({
  version: z.literal(1), readerRevision: z.number().int().positive(), binding: bindingSchema, changeToken: z.string().min(1),
}).strict();
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 5 * 60 * 1_000;
const TRANSFERS_AT_ONCE = 8;
const TABLE_SAVE_EVERY = 200;
// Pictures and chats: a join leaves them to the passes after it.
const BULK = /^(?:pictures|threads[^/]*)\//;
type Table = z.infer<typeof tableSchema>;
type Binding = z.infer<typeof bindingSchema>;
type ContentFile = DriveFile & { md5Checksum: string; size: string };

export interface DriveMirrorSummary {
  uploaded: string[];
  downloaded: string[];
  skipped: string[];
  conflicts: string[];
  failed: string[];
  duplicates: Array<{ path: string; selectedId: string; ids: string[] }>;
  retryAfterMs: number | null;
  driveFull: boolean;
  kindRescan?: true;
}

/** Local md5s by path, trusted while size and mtime hold; outlives one mirror so later passes skip rehashing. */
export type DriveHashes = Map<string, { size: bigint; mtimeNs: bigint; md5: string }>;
type Options = { owner: DriveOwner; mirrorPath: string; statePath: string; kindsPath?: string; allowKindRescan?: boolean; ownIds: DriveOwnIds; client: DriveClient; now?: () => number; uploads?: boolean; hashes?: DriveHashes; rateLimit?: { strikes: number }; chatFirst?: boolean; openThread?: string | null; preferred?: () => RequestedChat | undefined; bulk?: boolean; progress?: (done: number) => void; downloaded?: (path: string) => void; behind?: (paths: ReadonlySet<string>, done?: string, refused?: boolean) => void; listed?: (files: ReadonlyMap<string, readonly DriveFile[]> | null) => void };
const passes = new Set<string>();
const samePath = (a: string, b: string) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
const md5 = (bytes: Uint8Array) => createHash("md5").update(bytes).digest("hex");
export const drivePathHash = (path: string) => createHash("sha256").update(path).digest("hex").slice(0, 32);

export function encodeDrivePath(path: string): string {
  if (!validPath(path)) throw new DriveMirrorError("unsafe-path");
  return encodeURIComponent(path);
}

export function decodeDrivePath(name: string): string | null {
  try {
    const path = decodeURIComponent(name);
    return validPath(path) && encodeDrivePath(path) === name ? path : null;
  } catch {
    return null;
  }
}

// Bump when a sync path kind or payload family becomes readable.
export const DRIVE_READER_REVISION = 11;

export function drivePathRule(path: string, ids: DriveOwnIds): DrivePathRule {
  if (!validPath(path)) return "unknown";
  if (path.startsWith("models/tts/") || path.endsWith(".tmp")) return "ignore";
  const parts = path.split("/");
  const [root] = parts;
  if (path === "workspace.json" || ["assets", "pictures", "threads", "memory"].includes(root)) return "once";
  if (root === "changes" && parts.length === 2 && /^\d+-[A-Za-z0-9._-]+\.(?:json|notes|paths|pin|style|look|trash|archive|room|photo)$/.test(parts[1])) {
    return parts[1].replace(/^\d+-/, "").startsWith(`${ids.profileDeviceId}-`) ? "own" : "once";
  }
  if (root === "devices" && parts.length === 2 && parts[1].endsWith(".json")) return parts[1] === `${ids.profileDeviceId}.json` ? "own" : "peer";
  if (/^memory-v2(?: \([1-9]\d*\))?$/.test(root) && parts.length === 3 && /^[0-9a-f]{12}\.json$/.test(parts[2])) return parts[2] === `${ids.memoryDeviceId}.json` ? "own" : "peer";
  if (/^threads-v2(?: \([1-9]\d*\))?$/.test(root) && parts.length === 5) {
    if (sealedChatFile(parts[4])) return "once";
    if (parts[4] === "head.json") return parts[3] === ids.writerId ? "own" : "peer";
  }
  if (root === "board" && parts.length === 3 && /^(?:p[0-9a-f]{24}|deleted)\.json$/.test(parts[2])) return parts[1] === ids.profileDeviceId ? "own" : "peer";
  return "unknown";
}

/** A chat file that never changes once written; a head may need it, so it travels first. */
function sealedChatFile(name: string): boolean {
  return /^seg-[1-9]\d*-[1-9]\d*\.json\.gz$/.test(name) || SYNC_RELAY_FILE.test(name);
}

function priority(path: string, rule: DrivePathRule, chatFirst = false, openThread?: string | null, bulk = true): number {
  // This PC's presence goes first: its record waiting behind a catch-up reads as Offline to the others.
  if (rule === "own" && path.startsWith("devices/")) return -1;
  if (path === "workspace.json") return 0;
  // A joining PC shows the bots and the other PCs as soon as these land.
  if (!bulk && (path.startsWith("changes/") || path.startsWith("devices/"))) return 0;
  if (path.startsWith("assets/")) return 1;
  const chat = chatPart(path);
  // Other chats share one tier so each shows once its own files land; each() holds a head until its segments do.
  if (chatFirst && chat) return chat.thread === openThread ? 2 + Number(chat.head) : 4;
  const offset = chatFirst ? 4 : 0;
  if (path.startsWith("pictures/")) return 2 + offset;
  if (chat && !chat.head) return 3 + offset;
  if (path.startsWith("changes/")) return 4 + offset;
  if (/^memory-v2(?: \([1-9]\d*\))?\//.test(path)) return 6 + offset;
  if (path.endsWith("/head.json")) return 7 + offset;
  if (path.startsWith("devices/")) return 8 + offset;
  return 5 + offset;
}

interface RequestedChat { threadId: string; botSyncId?: string }

function wantsChat(path: string, chat: RequestedChat): boolean {
  const part = chatPart(path);
  return !!part && (chat.botSyncId ? path.split("/")[1] === chat.botSyncId : part.thread === chat.threadId);
}

function chatPart(path: string): { thread: string; head: boolean } | null {
  const match = /^threads-v2(?: \([1-9]\d*\))?\/[^/]+\/([^/]+)\/[^/]+\/([^/]+)$/.exec(path);
  return match && (match[2] === "head.json" || sealedChatFile(match[2])) ? { thread: match[1], head: match[2] === "head.json" } : null;
}

function canonicalPath(path: string): string {
  let parent = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try {
      return resolve(realpathSync.native(parent), ...missing.reverse());
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw new DriveMirrorError("unsafe-path");
      const next = dirname(parent);
      if (next === parent) throw new DriveMirrorError("unsafe-path");
      missing.push(relative(next, parent));
      parent = next;
    }
  }
}

function fileStat(path: string): BigIntStats | null {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

const identityOf = (stat: BigIntStats | null) => stat && `${stat.dev}:${stat.ino}`;
const fileIdentity = (path: string) => identityOf(fileStat(path));

function readTable(statePath: string): Table | null {
  try {
    if (lstatSync(statePath).isSymbolicLink()) throw new DriveMirrorError("unsafe-path");
    return tableSchema.parse(JSON.parse(readFileSync(statePath, "utf8")));
  } catch (error) {
    if (error instanceof DriveMirrorError) throw error;
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw new DriveMirrorError("corrupt-table");
  }
}

function sameBinding(a: Binding, b: Binding): boolean {
  return a.owner.issuer === b.owner.issuer && a.owner.sub === b.owner.sub && a.rootId === b.rootId
    && samePath(a.mirrorPath, b.mirrorPath) && a.generation === b.generation;
}

const uploadHeader = ({ owner, rootId, generation }: Binding) => JSON.stringify([owner.sub, rootId, generation]);
const syncUploads = promisify(fsync);

/** The saved line, or undefined where a power cut left empty bytes or half a line. */
function savedLine<T>(line: string, schema: z.ZodType<T>): T | undefined {
  try { return schema.safeParse(JSON.parse(line)).data; } catch { return; }
}

/** A receipt that cannot be read confirms nothing: its file is looked up on Drive again. */
function recoverUploads(path: string, table: Table): boolean {
  const stat = fileStat(path);
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1n) throw new DriveMirrorError("unsafe-path");
  const lines = readFileSync(path, "utf8").split("\n");
  const header = lines.shift()!;
  if (!savedLine(header, z.array(z.unknown()))) return true;
  if (header !== uploadHeader(table.binding)) throw new DriveMirrorError("binding");
  for (const line of lines) {
    const receipt = savedLine(line, uploadSchema);
    if (receipt) table.files[receipt[0]] ??= receipt[1];
  }
  return true;
}

export async function renameDriveFile(source: string, target: string, check: () => void, rename = renameSync): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    check();
    try {
      rename(source, target);
      return;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && (error.code === "EBUSY" || error.code === "EPERM")) || attempt === 3) throw error;
      await delay(25 * (attempt + 1));
    }
  }
}

export function createDriveMirror(options: Options) {
  const owner = ownerSchema.parse(options.owner);
  const ids = driveOwnIdsSchema.parse(options.ownIds);
  const mirrorPath = resolve(options.mirrorPath);
  const statePath = canonicalPath(options.statePath);
  const uploadPath = `${statePath}.uploads`;
  const stateRelative = relative(canonicalPath(mirrorPath), statePath);
  if (!stateRelative || (!isAbsolute(stateRelative) && stateRelative !== ".." && !stateRelative.startsWith(`..${sep}`))) throw new DriveMirrorError("unsafe-path");
  const kindsRequested = options.kindsPath ? resolve(options.kindsPath) : null;
  const kindsPath = kindsRequested ? canonicalPath(kindsRequested) : null;
  function checkKindsPath(): void {
    if (!kindsPath || !kindsRequested) return;
    const path = canonicalPath(kindsRequested);
    const rel = relative(canonicalPath(mirrorPath), path);
    const stat = fileStat(kindsRequested);
    if (!samePath(path, kindsPath) || !rel || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
      || samePath(path, statePath) || samePath(path, uploadPath) || (stat && (!stat.isFile() || stat.isSymbolicLink()))
      || (stat && identityOf(stat) === fileIdentity(statePath))) throw new DriveMirrorError("unsafe-path");
  }
  checkKindsPath();
  const client = options.client;
  const now = options.now ?? Date.now;
  const hashes: DriveHashes = options.hashes ?? new Map();
  let rootIdentity: { dev: number; ino: number } | null = null;
  let bound: Binding | null = null;
  let inflight: Promise<DriveMirrorSummary> | null = null;
  const rateLimit = options.rateLimit ?? { strikes: 0 };

  function checkRoot(): void {
    try {
      const stat = lstatSync(mirrorPath);
      if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(realpathSync(mirrorPath), mirrorPath)
        || (rootIdentity && (rootIdentity.dev !== stat.dev || rootIdentity.ino !== stat.ino))) throw new DriveMirrorError("mirror-unavailable");
      rootIdentity ??= { dev: stat.dev, ino: stat.ino };
    } catch {
      throw new DriveMirrorError("mirror-unavailable");
    }
  }

  function parents(path: string, create: boolean): boolean {
    checkRoot();
    let dir = mirrorPath;
    for (const part of path.split("/").slice(0, -1)) {
      dir = join(dir, part);
      let stat;
      try {
        stat = lstatSync(dir);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        if (!create) return false;
        mkdirSync(dir);
        stat = lstatSync(dir);
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new DriveMirrorError("unsafe-path");
    }
    return true;
  }

  function localStat(path: string, known?: BigIntStats | null): BigIntStats | null {
    if (known === undefined && !parents(path, false)) return null;
    const stat = known === undefined ? fileStat(join(mirrorPath, ...path.split("/"))) : known;
    if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw new DriveMirrorError("unsafe-path");
    return stat;
  }

  const assertSafePath = (path: string) => localStat(path) !== null;

  function localBytes(path: string): Buffer | null {
    return assertSafePath(path) ? readFileSync(join(mirrorPath, ...path.split("/"))) : null;
  }

  function localHash(path: string, known?: BigIntStats | null): { md5: string; size: string } | null {
    const stat = localStat(path, known);
    if (!stat) {
      hashes.delete(path);
      return null;
    }
    const cached = hashes.get(path);
    if (cached?.size === stat.size && cached.mtimeNs === stat.mtimeNs) return { md5: cached.md5, size: String(cached.size) };
    const bytes = readFileSync(join(mirrorPath, ...path.split("/")));
    const local = { md5: md5(bytes), size: String(bytes.byteLength) };
    // A same-size write within this mtime tick would look unchanged, so fresh files are hashed again next pass.
    if (bytes.byteLength === Number(stat.size) && Date.now() - Number(stat.mtimeMs) > 2_000) hashes.set(path, { size: stat.size, mtimeNs: stat.mtimeNs, md5: local.md5 });
    else hashes.delete(path);
    return local;
  }

  function ownTargetPath(path: string): string | null {
    const parts = path.split("/");
    if (parts[0] === "devices" && parts.length === 2) parts[1] = `${ids.profileDeviceId}.json`;
    else if (/^memory-v2(?: \([1-9]\d*\))?$/.test(parts[0]) && parts.length === 3) parts[2] = `${ids.memoryDeviceId}.json`;
    else if (/^threads-v2(?: \([1-9]\d*\))?$/.test(parts[0]) && parts.length === 5 && parts[4] === "head.json") parts[3] = ids.writerId;
    else if (parts[0] === "changes" && parts.length === 2) {
      const prefix = /^\d+-/.exec(parts[1])?.[0];
      if (!prefix) return null;
      parts[1] = `${prefix}${ids.profileDeviceId}${parts[1].slice(prefix.length + ids.profileDeviceId.length)}`;
    } else return null;
    const own = parts.join("/");
    return drivePathRule(own, ids) === "own" ? own : null;
  }

  function assertDownloadPath(path: string, ownPaths: string[]): boolean {
    const exists = assertSafePath(path);
    const target = join(mirrorPath, ...path.split("/"));
    const resolved = canonicalPath(target);
    if (drivePathRule(relative(mirrorPath, resolved).split(sep).join("/"), ids) === "own") throw new DriveMirrorError("path-alias");
    const identity = fileIdentity(target);
    const candidate = ownTargetPath(path);
    for (const own of candidate ? [...ownPaths, candidate] : ownPaths) {
      const ownTarget = join(mirrorPath, ...own.split("/"));
      if (samePath(resolved, canonicalPath(ownTarget)) || (identity && identity === fileIdentity(ownTarget))) throw new DriveMirrorError("path-alias");
    }
    return exists;
  }

  async function download(path: string, bytes: Buffer, once: boolean, check: () => void, ownPaths: string[], flush: () => void): Promise<boolean> {
    check();
    parents(path, true);
    const target = join(mirrorPath, ...path.split("/"));
    const tmp = `${target}.${randomUUID()}.tmp`;
    const fd = openSync(tmp, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      check();
      assertDownloadPath(path, ownPaths);
      if (!once) await renameDriveFile(tmp, target, () => {
        check();
        if (assertDownloadPath(path, ownPaths)) flush();
      });
      else {
        try {
          linkSync(tmp, target);
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
          throw error;
        }
      }
      return true;
    } finally {
      try { unlinkSync(tmp); } catch { /* already renamed or unavailable */ }
    }
  }

  async function run(): Promise<DriveMirrorSummary> {
    checkRoot();
    // The table as read here or last written by save(); any other rewrite changes its stat.
    let checked = lstatSync(statePath, { bigint: true, throwIfNoEntry: false });
    let table = readTable(statePath);
    if (table && (table.binding.owner.issuer !== owner.issuer || table.binding.owner.sub !== owner.sub || !samePath(table.binding.mirrorPath, mirrorPath))) throw new DriveMirrorError("binding");
    if (bound && (!table || !sameBinding(table.binding, bound))) throw new DriveMirrorError(table ? "binding" : "missing-table");
    if (!table) {
      if (fileStat(uploadPath)) throw new DriveMirrorError("missing-table");
      table = { version: 1, binding: { owner, rootId: null, mirrorPath, generation: 1 }, files: {}, syncedAt: now() };
      mkdirSync(dirname(statePath), { recursive: true });
      writeFileAtomic(statePath, `${JSON.stringify(table, null, 2)}\n`, { mode: 0o600 });
    }
    let captured = structuredClone(table.binding);
    let receipts: { fd: number; offset: number; lines: string } | undefined;
    let writing = Promise.resolve();
    let pending: Promise<void> | undefined;
    let unsaved = 0;
    bound = structuredClone(captured);
    function check(): void {
      checkRoot();
      const stat = lstatSync(statePath, { bigint: true, throwIfNoEntry: false });
      if (stat && checked && stat.ino === checked.ino && stat.size === checked.size && stat.mtimeNs === checked.mtimeNs) return;
      const current = readTable(statePath);
      if (!current) throw new DriveMirrorError("missing-table");
      if (!sameBinding(current.binding, captured)) throw new DriveMirrorError("binding");
      checked = stat;
    }
    function save(): void {
      check();
      table!.syncedAt = now();
      writeFileAtomic(statePath, `${JSON.stringify(table, null, 2)}\n`, { mode: 0o600 });
      checked = lstatSync(statePath, { bigint: true });
      unsaved = 0;
      if (receipts) {
        ftruncateSync(receipts.fd);
        receipts.offset = 0;
        receipts.lines = "";
      }
    }
    function flush(): void {
      if (unsaved) save();
    }
    if (recoverUploads(uploadPath, table)) {
      save();
      unlinkSync(uploadPath);
    }
    let done = options.progress ? Object.keys(table.files).length : 0;
    options.progress?.(done);
    const summary: DriveMirrorSummary = { uploaded: [], downloaded: [], skipped: [], conflicts: [], failed: [], duplicates: [], retryAfterMs: null, driveFull: false };
    let uploads = options.uploads ?? true;
    function held(): boolean {
      if (!uploads) summary.driveFull = true;
      return !uploads;
    }
    function rateWait(error: DriveClientError): number {
      if (error.retryAfterMs !== null) return Math.min(error.retryAfterMs, RETRY_MAX_MS);
      const wait = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** rateLimit.strikes);
      if (rateLimit.strikes < 20) rateLimit.strikes += 1;
      return wait;
    }
    async function drive<T>(work: () => Promise<T>): Promise<T | null> {
      check();
      try {
        const result = await work();
        check();
        return result;
      } catch (error) {
        check();
        if (error instanceof DriveClientError && error.rateLimited) {
          summary.retryAfterMs = rateWait(error);
          return null;
        }
        if (error instanceof DriveClientError && error.driveFull) {
          summary.driveFull = true;
          return null;
        }
        throw error;
      }
    }
    let createdThisPass = false;
    if (!table.binding.rootId) {
      const root = await drive(() => client.findOrCreateRoot());
      if (!root) return summary;
      if (root.trashed || root.mimeType !== "application/vnd.google-apps.folder" || root.appProperties?.winkRoot !== "1") throw new DriveMirrorError("invalid-remote");
      table.binding.rootId = root.id;
      save();
      captured = structuredClone(table.binding);
      bound = structuredClone(captured);
      createdThisPass = true;
    }
    const rootId = table.binding.rootId;
    if (!rootId) throw new DriveMirrorError("invalid-remote");
    let got: DriveFile;
    try {
      const found = await drive(() => client.getFile(rootId));
      if (!found) return summary;
      got = found;
    } catch (error) {
      // A 404 on the pass that just bound the root is search lag, not a lost root.
      if (error instanceof DriveClientError && error.status === 404 && createdThisPass) {
        summary.retryAfterMs = RETRY_BASE_MS;
        return summary;
      }
      if (error instanceof DriveClientError && error.status === 404) throw new DriveMirrorError("split-root");
      throw error;
    }
    if (got.trashed || got.mimeType !== "application/vnd.google-apps.folder" || got.appProperties?.winkRoot !== "1") throw new DriveMirrorError("split-root");
    const listedRoots = await drive(() => client.listRoots());
    if (!listedRoots) return summary;
    const roots = listedRoots.some((item) => item.id === rootId) ? listedRoots : [...listedRoots, got].sort((a, b) => Date.parse(a.createdTime) - Date.parse(b.createdTime) || a.id.localeCompare(b.id));
    if (roots[0]?.id !== rootId) throw new DriveMirrorError("split-root");
    if (roots.length > 1) summary.duplicates.push({ path: "", selectedId: roots[0].id, ids: roots.map((item) => item.id) });
    checkKindsPath();
    let kindsMatch = false;
    if (kindsPath) {
      try {
        const receipt = kindsSchema.parse(JSON.parse(readFileSync(kindsPath, "utf8")));
        kindsMatch = receipt.readerRevision === DRIVE_READER_REVISION && sameBinding(receipt.binding, captured) && receipt.changeToken === table.changeToken;
      } catch {}
    }
    const kindRescan = !!kindsPath && !kindsMatch && !!options.allowKindRescan && !!table.changeToken;
    if (kindRescan) summary.kindRescan = true;
    const handled = kindRescan ? { ...table.files } : null;
    const remote = new Map<string, ContentFile[]>();
    const selectedHeads = new Map<string, ContentFile>();
    function notifyListed(): void {
      if (!handled && !selectedHeads.size) { options.listed?.(remote); return; }
      const projected = new Map(remote);
      for (const [path, file] of selectedHeads) projected.set(path, [file]);
      for (const [path, copies] of projected) {
        // Only unchanged peer heads: a maintenance rescan must not hold sends for chats it won't download again.
        if (!path.startsWith("threads-v2") || !path.endsWith("/head.json") || drivePathRule(path, ids) !== "peer") continue;
        const previous = handled?.[path];
        if (previous && copies.some((file) => same(file, previous))) projected.delete(path);
      }
      options.listed?.(projected);
    }
    const remotePaths = new Set<string>();
    const changed = new Set<string>();
    function accept(file: DriveFile): string | null {
      const path = decodeDrivePath(file.name);
      if (!path || file.trashed || file.appProperties?.ph !== drivePathHash(path) || file.mimeType === "application/vnd.google-apps.folder") {
        summary.skipped.push(path ?? file.name);
        return null;
      }
      if (process.platform === "win32" && path.split("/").some((part) => /~\d/.test(part))) throw new DriveMirrorError("path-alias");
      if (drivePathRule(path, ids) === "ignore") { summary.skipped.push(path); return null; }
      remotePaths.add(path);
      if (drivePathRule(path, ids) === "unknown") { summary.skipped.push(path); return null; }
      if (!hasContent(file)) throw new DriveMirrorError("invalid-remote");
      const copies = remote.get(path) ?? [];
      const index = copies.findIndex((copy) => copy.id === file.id);
      if (index < 0 || copies[index].md5Checksum !== file.md5Checksum) selectedHeads.delete(path);
      if (index >= 0) copies[index] = file;
      else copies.push(file);
      remote.set(path, copies);
      return path;
    }
    function drop(path: string, id: string): void {
      selectedHeads.delete(path);
      const copies = (remote.get(path) ?? []).filter((copy) => copy.id !== id);
      if (copies.length) remote.set(path, copies);
      else remote.delete(path);
      changed.add(path);
      remotePaths.add(path);
    }
    function tracked(): Map<string, string> {
      const byId = new Map<string, string>();
      for (const [path, entry] of Object.entries(table!.files)) if (!byId.has(entry.driveId)) byId.set(entry.driveId, path);
      return byId;
    }
    function ingestChange(change: DriveChange, byId: Map<string, string>): string | null {
      const known = byId.get(change.fileId) ?? null;
      const inside = change.parents.includes(rootId);
      if (change.file && !inside) {
        if (!known) return null;
        drop(known, change.fileId);
        return known;
      }
      if (change.removed || !change.file || change.file.trashed) {
        const path = known ?? (change.file ? decodeDrivePath(change.file.name) : null);
        if (!path || (!inside && !known)) return null;
        drop(path, change.fileId);
        return path;
      }
      const path = accept(change.file);
      if (path) changed.add(path);
      return path;
    }
    let fullList = kindRescan;
    let cursor = "";
    const savedToken = table.changeToken;
    if (savedToken && !kindRescan) {
      try {
        const page = await drive(() => client.listChanges(savedToken));
        if (!page) { options.listed?.(null); return summary; }
        const byId = tracked();
        for (const change of page.changes) ingestChange(change, byId);
        cursor = page.newStartPageToken;
      } catch (error) {
        if (!(error instanceof DriveClientError) || error.rateLimited || (error.status !== 404 && error.status !== 410)) {
          options.listed?.(null);
          throw error;
        }
        delete table.changeToken;
        fullList = true;
      }
    } else fullList = true;
    if (fullList) {
      // Cursor from before the listing, then one catch-up, so a write during the pass is not lost.
      const token = await drive(() => client.getStartPageToken());
      if (!token) return summary;
      cursor = token;
      const files = await drive(() => client.listChildren(rootId));
      if (!files) return summary;
      for (const file of files) accept(file);
    }
    notifyListed();
    const paths = new Set([...remotePaths, ...Object.keys(table.files)]);
    let awake = performance.now();
    async function breathe(): Promise<void> {
      if (performance.now() - awake < 20) return;
      await yieldLoop();
      awake = performance.now();
    }
    const folders = new Set([""]);
    async function scan(dir: string, prefix: string): Promise<void> {
      await breathe();
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.name.endsWith(".tmp")) { summary.skipped.push(path); continue; }
        if (!validPath(path) || entry.isSymbolicLink()) throw new DriveMirrorError("unsafe-path");
        if (entry.isDirectory()) {
          folders.add(path);
          await scan(join(dir, entry.name), path);
        } else if (entry.isFile()) paths.add(path);
        else throw new DriveMirrorError("unsafe-path");
      }
    }
    await scan(mirrorPath, "");

    // scan() refused links, so a scanned folder resolves to itself; identities still catch hard links and short names.
    const realRoot = canonicalPath(mirrorPath);
    const realFolders = new Map<string, string>();
    function resolveFile(path: string): string {
      const parts = path.split("/");
      const name = parts.pop()!;
      const folder = parts.join("/");
      if (folders.has(folder)) return join(realRoot, ...parts, name);
      const real = realFolders.get(folder) ?? canonicalPath(join(mirrorPath, ...parts));
      realFolders.set(folder, real);
      return join(real, name);
    }
    const names = new Set<string>();
    const resolvedPaths = new Set<string>();
    const identities = new Set<string>();
    const stats = new Map<string, BigIntStats>();
    const kindsIdentity = kindsPath ? fileIdentity(kindsPath) : null;
    for (const path of paths) {
      await breathe();
      const name = process.platform === "win32" ? path.toLowerCase() : path;
      const target = join(mirrorPath, ...path.split("/"));
      const resolved = resolveFile(path);
      const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
      const stat = fileStat(target);
      if (stat) stats.set(path, stat);
      const identity = identityOf(stat);
      if (identity && identity === kindsIdentity) throw new DriveMirrorError("path-alias");
      if (names.has(name) || resolvedPaths.has(key) || (identity && identities.has(identity))) throw new DriveMirrorError("path-alias");
      const own = ownTargetPath(path);
      if (own && drivePathRule(path, ids) !== "own") {
        const ownTarget = join(mirrorPath, ...own.split("/"));
        if (samePath(resolved, resolveFile(own)) || (identity && identity === fileIdentity(ownTarget))) throw new DriveMirrorError("path-alias");
      }
      names.add(name);
      resolvedPaths.add(key);
      if (identity) identities.add(identity);
    }
    const ownPaths = [...paths].filter((path) => drivePathRule(path, ids) === "own");

    function recordUpload(path: string, entry: Table["files"][string]): Promise<void> {
      receipts ??= { fd: openSync(uploadPath, "wx", 0o600), offset: 0, lines: "" };
      receipts.lines += JSON.stringify([path, entry]) + "\n";
      // Replies during one disk flush share the next. Each worker keeps its slot until its receipt is durable.
      if (pending) return pending;
      writing = writing.then(() => {
        pending = undefined;
        if (!receipts?.lines) return;
        const header = receipts.offset ? "" : uploadHeader(captured) + "\n";
        const line = Buffer.from(header + receipts.lines);
        const written = writeSync(receipts.fd, line, 0, line.length, receipts.offset);
        if (written !== line.length) throw new DriveMirrorError("corrupt-table");
        receipts.offset += written;
        receipts.lines = "";
        return syncUploads(receipts.fd);
      });
      pending = writing;
      return pending;
    }

    function track(path: string, file: ContentFile, created = false): Promise<void> | void {
      const previous = table!.files[path];
      if (previous?.driveId === file.id && previous.md5 === file.md5Checksum && previous.size === file.size) return;
      const entry = { driveId: file.id, md5: file.md5Checksum, size: file.size };
      table!.files[path] = entry;
      if (!previous) options.progress?.(++done);
      if (++unsaved === TABLE_SAVE_EVERY) save();
      else if (created && !previous) return recordUpload(path, entry);
    }

    function needsWork(path: string): boolean {
      if (fullList || changed.has(path)) return true;
      const entry = table!.files[path];
      // Under a folder scan() checked, the alias check's stat stands in; a write after it shows next pass.
      const local = localHash(path, folders.has(path.slice(0, Math.max(0, path.lastIndexOf("/")))) ? stats.get(path) ?? null : undefined);
      if (!entry) return local !== null || remote.has(path);
      if (!local) return drivePathRule(path, ids) === "peer" || drivePathRule(path, ids) === "once";
      return entry.md5 !== local.md5 || entry.size !== local.size;
    }

    async function cacheHeadCopies(path: string, winner: ContentFile, copies: ContentFile[], readable: Map<ContentFile, Buffer>): Promise<boolean> {
      // These filenames are local to the mirror and are ignored by Drive path classification.
      const dir = path.slice(0, -"head.json".length);
      const keep = new Set(copies.filter((copy) => copy.md5Checksum !== winner.md5Checksum).map((copy) => copy.md5Checksum));
      let written = false;
      if (parents(path, false)) {
        for (const name of readdirSync(join(mirrorPath, dir))) {
          const match = DRIVE_HEAD_COPY.exec(name);
          if (match && !keep.has(match[1]) && assertSafePath(dir + name)) {
            check();
            flush();
            unlinkSync(join(mirrorPath, dir, name));
          }
        }
      }
      for (const [copy, bytes] of readable) {
        if (copy === winner) continue;
        const target = `${dir}head.drive-${copy.md5Checksum}.json`;
        const local = localHash(target);
        if (!local || !same(copy, local)) written = await download(target, bytes, false, check, ownPaths, flush) || written;
      }
      return written;
    }

    async function syncPath(path: string): Promise<void> {
      check();
      const rule = drivePathRule(path, ids);
      if (rule === "ignore" || rule === "unknown") { summary.skipped.push(path); return; }
      let copies = remote.get(path) ?? [];
      const known = table!.files[path];
      const peerHead = rule === "peer" && chatPart(path)?.head;
      const refreshHead = !fullList && peerHead;
      if (copies.length === 0 || refreshHead) {
        const name = encodeDrivePath(path);
        if (known && !copies.some((copy) => copy.id === known.driveId)) {
          try {
            const placed = await client.getPlaced(known.driveId);
            check();
            if (!placed.file.trashed && placed.parents.includes(rootId) && placed.file.name === name) accept(placed.file);
          } catch (error) {
            check();
            // 404 means that copy is gone. A rate limit still has to stop the pass.
            if (!(error instanceof DriveClientError) || error.status !== 404) throw error;
          }
        }
        // A delta can omit sibling heads with the same name.
        if (refreshHead || (!known && !fullList && assertSafePath(path))) {
          const found = await client.listNamed(rootId, name);
          check();
          for (const file of found) accept(file);
        }
        copies = remote.get(path) ?? [];
      }
      copies.sort((a, b) => rule === "once"
        ? Date.parse(a.createdTime) - Date.parse(b.createdTime) || a.id.localeCompare(b.id)
        : Date.parse(b.modifiedTime) - Date.parse(a.modifiedTime) || Date.parse(b.createdTime) - Date.parse(a.createdTime) || a.id.localeCompare(b.id));
      let file = copies[0];
      let selectedBytes: Buffer | undefined;
      const local = localHash(path);
      const avatar = syncAvatarHash(path);
      const matchesName = (bytes: Buffer) => !avatar || createHash("sha256").update(bytes).digest("hex") === avatar;
      if (avatar && copies.length > 1) {
        const bytes = local && localBytes(path);
        if (bytes && matchesName(bytes)) {
          file = copies.find((copy) => matches(copy, bytes)) ?? file;
        } else {
          for (const copy of copies) {
            if (local && same(copy, local)) continue;
            const candidate = await client.downloadFile(copy.id, copy.size);
            check();
            if (!matches(copy, candidate) || !matchesName(candidate)) continue;
            file = copy;
            selectedBytes = candidate;
            break;
          }
          if (!selectedBytes) { summary.conflicts.push(path); return; }
        }
      }
      const readable = new Map<ContentFile, Buffer>();
      if (peerHead && copies.length > 1) {
        const [, botSyncId, threadId, writer] = path.split("/");
        let generation = 0;
        let unavailable: DriveClientError | DriveMirrorError | undefined;
        const checked = new Set<string>();
        for (const copy of copies) {
          if (checked.has(copy.md5Checksum) || Number(copy.size) > THREAD_SYNC_V2_HEAD_BYTES) continue;
          let bytes: Buffer;
          try {
            bytes = await client.downloadFile(copy.id, copy.size, THREAD_SYNC_V2_HEAD_BYTES);
          } catch (error) {
            check();
            if (!(error instanceof DriveClientError) || error.rateLimited) throw error;
            unavailable = error;
            continue;
          }
          check();
          if (!matches(copy, bytes)) {
            unavailable = new DriveMirrorError("content-changed");
            continue;
          }
          checked.add(copy.md5Checksum);
          let candidate: number;
          try { candidate = decodeThreadHead(bytes, { botSyncId, threadId }, writer).generation; }
          catch { continue; }
          readable.set(copy, bytes);
          if (candidate <= generation) continue;
          generation = candidate;
          file = copy;
          selectedBytes = bytes;
        }
        if (unavailable && !selectedBytes) throw unavailable;
        if (unavailable) summary.failed.push(path);
        if (selectedBytes) {
          selectedHeads.set(path, file);
          const previous = handled?.[path];
          if (!previous || !same(file, previous)) options.listed?.(new Map([[path, [file]]]));
        }
      }
      if (copies.length > 1 && !summary.duplicates.some((item) => item.path === path)) {
        summary.duplicates.push({ path, selectedId: file.id, ids: copies.map((copy) => copy.id) });
        if (rule === "once" && copies.some((copy) => copy.md5Checksum !== file.md5Checksum || copy.size !== file.size) && !summary.conflicts.includes(path)) summary.conflicts.push(path);
      }
      if (peerHead && file && (Number(file.size) > THREAD_SYNC_V2_HEAD_BYTES || (copies.length > 1 && !selectedBytes))) {
        summary.skipped.push(path);
        return;
      }
      const copiesWritten = peerHead && file && await cacheHeadCopies(path, file, copies, readable);
      // Only a content-addressed picture can prove which of two different copies is whole.
      const repair = avatar && local && file && !same(file, local) ? localBytes(path) : null;
      if (!file) {
        if (!local) { summary.skipped.push(path); return; }
        if (held()) return;
        const bytes = localBytes(path);
        if (!bytes) { summary.skipped.push(path); return; }
        if (!matchesName(bytes)) { summary.conflicts.push(path); return; }
        const created = await client.createFile(rootId, encodeDrivePath(path), { ph: drivePathHash(path) }, bytes);
        check();
        if (!hasContent(created) || !matches(created, bytes) || created.name !== encodeDrivePath(path) || created.appProperties?.ph !== drivePathHash(path) || created.trashed) throw new DriveMirrorError("invalid-remote");
        summary.uploaded.push(path);
        await track(path, created, true);
      } else if (local && same(file, local)) {
        if (copiesWritten) summary.downloaded.push(path);
        else summary.skipped.push(path);
        track(path, file);
        if (copiesWritten) options.downloaded?.(path);
      } else if (rule === "once" && local && !avatar) {
        if (!summary.conflicts.includes(path)) summary.conflicts.push(path);
      } else if (rule === "own" || (repair && matchesName(repair))) {
        if (!local) { summary.skipped.push(path); return; }
        if (held()) return;
        const bytes = repair ?? localBytes(path);
        if (!bytes) { summary.skipped.push(path); return; }
        flush();
        const updated = await client.updateMedia(file.id, bytes);
        check();
        if (!hasContent(updated) || updated.id !== file.id || !matches(updated, bytes) || updated.trashed) throw new DriveMirrorError("invalid-remote");
        summary.uploaded.push(path);
        track(path, updated);
      } else {
        const downloaded = selectedBytes ?? await client.downloadFile(file.id, file.size, peerHead ? THREAD_SYNC_V2_HEAD_BYTES : undefined).catch((error) => {
          if (error instanceof DriveClientError && error.driveFull) summary.failed.push(path);
          throw error;
        });
        check();
        if (!matches(file, downloaded)) throw new DriveMirrorError("content-changed");
        if (!matchesName(downloaded)) { summary.conflicts.push(path); return; }
        const written = await download(path, downloaded, rule === "once" && !repair, check, ownPaths, flush);
        check();
        const current = localHash(path);
        if (current && same(file, current)) {
          if (written) summary.downloaded.push(path);
          else summary.skipped.push(path);
          track(path, file);
          if (written) options.downloaded?.(path);
        } else if (!summary.conflicts.includes(path)) summary.conflicts.push(path);
      }
    }
    const behind = new Set([...paths].filter((path) => {
      const rule = drivePathRule(path, ids);
      if (rule !== "peer" && rule !== "once") return false;
      const copies = remote.get(path);
      // A delta omits an unchanged head even when this PC lost its copy.
      if (!stats.has(path) && table!.files[path] && chatPart(path)) return true;
      return !!copies?.length && !copies.some((copy) => copy.md5Checksum === table!.files[path]?.md5);
    }));
    options.behind?.(behind);
    const landed = (path: string) => {
      if (behind.delete(path)) options.behind?.(behind, path);
    };
    let stopped = false;
    async function one(path: string): Promise<void> {
      await breathe();
      if (!needsWork(path)) { summary.skipped.push(path); landed(path); return; }
      try {
        await syncPath(path);
        landed(path);
      } catch (error) {
        check();
        if (error instanceof DriveClientError && error.rateLimited) {
          // Transfers in flight share one strike, or the backoff would jump by 2^8.
          if (!stopped) summary.retryAfterMs = rateWait(error);
          stopped = true;
          return;
        }
        if (error instanceof DriveClientError && error.driveFull) {
          summary.driveFull = true;
          uploads = false;
          return;
        }
        // a peer rewrote the file after the listing; the next pass lists its new copy
        const changed = error instanceof DriveMirrorError && error.problem === "content-changed";
        if (!changed && (!(error instanceof DriveClientError) || (error.status >= 200 && error.status < 300))) throw error;
        summary.failed.push(path);
        if (behind.delete(path)) options.behind?.(behind, path, true);
      }
    }
    // One priority tier at a time; a throw still waits for the rest in flight so no save lands after the pass.
    async function each(items: Iterable<string>): Promise<void> {
      const list = [...items];
      const ranks = new Map(list.map((path) => [path, priority(path, drivePathRule(path, ids), options.chatFirst, options.openThread, options.bulk)]));
      const rank = (path: string) => ranks.get(path)!;
      const active = new Map<string, number>();
      for (const path of list) {
        const chat = chatPart(path);
        if (chat?.head) for (const copy of remote.get(path) ?? []) active.set(chat.thread, Math.max(active.get(chat.thread) ?? 0, Date.parse(copy.modifiedTime)));
      }
      // On a chat-first pass, most recently active chat first, its segments before its head.
      const byChat = (a: string, b: string) => {
        if (!options.chatFirst) return 0;
        const [x, y] = [chatPart(a), chatPart(b)];
        if (!x || !y) return 0;
        return (active.get(y.thread) ?? 0) - (active.get(x.thread) ?? 0) || x.thread.localeCompare(y.thread) || Number(x.head) - Number(y.head);
      };
      const tiers = new Map<number, string[]>();
      for (const path of list.sort((a, b) => rank(a) - rank(b) || byChat(a, b) || a.localeCompare(b))) {
        // Keep the remembered chat first, but let a new click reach any chat still in the queue.
        const key = options.chatFirst && options.preferred && chatPart(path) ? 4 : rank(path);
        const tier = tiers.get(key);
        if (tier) tier.push(path);
        else tiers.set(key, [path]);
      }
      const thrown: unknown[] = [];
      for (const tier of tiers.values()) {
        const segments = new Map<string, number>();
        for (const path of tier) {
          const chat = chatPart(path);
          if (chat && !chat.head) segments.set(chat.thread, (segments.get(chat.thread) ?? 0) + 1);
        }
        const waiting: (() => void)[] = [];
        const inFlight = new Map<string, number>();
        const ready = (path: string) => {
          const chat = chatPart(path);
          return !chat?.head || !segments.get(chat.thread);
        };
        const worker = async () => {
          while (tier.length > 0 && !stopped && thrown.length === 0) {
            const wanted = options.preferred?.();
            const first = wanted ? tier.findIndex(path => wantsChat(path, wanted) && ready(path)) : -1;
            const next = Math.min(rank(tier[0]!), ...inFlight.values());
            const index = first >= 0 ? first : tier.findIndex(path => rank(path) === next && ready(path));
            if (index < 0) {
              await new Promise<void>((resolve) => waiting.push(resolve));
              continue;
            }
            const [path] = tier.splice(index, 1);
            inFlight.set(path, rank(path));
            try {
              await one(path);
            } catch (error) {
              thrown.push(error);
            } finally {
              inFlight.delete(path);
              const chat = chatPart(path);
              if (chat && !chat.head) segments.set(chat.thread, segments.get(chat.thread)! - 1);
              for (const wake of waiting.splice(0)) wake();
            }
          }
        };
        await Promise.all(Array.from({ length: TRANSFERS_AT_ONCE }, worker));
        if (thrown.length > 0) throw thrown[0];
        if (stopped) return;
      }
    }
    const wanted = (path: string) => options.bulk !== false || !BULK.test(path);
    try {
      await each([...paths].filter(wanted));
      if (stopped) return summary;
      if (fullList && summary.failed.length === 0) {
        const page = await drive(() => client.listChanges(cursor)).catch((error) => { options.listed?.(null); throw error; });
        if (!page) { options.listed?.(null); return summary; }
        const again: string[] = [];
        const byId = tracked();
        for (const change of page.changes) {
          const path = ingestChange(change, byId);
          if (path) again.push(path);
        }
        cursor = page.newStartPageToken;
        notifyListed();
        await each(new Set(again.filter(wanted)));
        if (stopped) return summary;
      }
    } finally {
      try {
        flush();
      } finally {
        if (receipts) {
          closeSync(receipts.fd);
          if (!receipts.offset) unlinkSync(uploadPath);
          receipts = undefined;
        }
      }
    }
    function remember(token: string): void {
      // A pass that left pictures and chats out keeps listing them until one takes them.
      if (summary.retryAfterMs !== null || !token || options.bulk === false) return;
      if (summary.failed.length > 0) {
        if (table!.changeToken !== undefined) {
          delete table!.changeToken;
          save();
        }
        return;
      }
      // A held upload keeps the old cursor, so its changes come back next pass.
      if (summary.driveFull) return;
      if (table!.changeToken === token) return;
      table!.changeToken = token;
      save();
    }
    remember(cursor);
    if (summary.retryAfterMs === null) rateLimit.strikes = 0;
    check();
    if (kindsPath && (fullList || kindsMatch) && summary.retryAfterMs === null && summary.failed.length === 0 && table.changeToken && !(kindsMatch && table.changeToken === savedToken)) {
      checkKindsPath();
      writeFileAtomic(kindsPath, `${JSON.stringify({ version: 1, readerRevision: DRIVE_READER_REVISION, binding: table.binding, changeToken: table.changeToken }, null, 2)}\n`, { mode: 0o600 });
    }
    summary.skipped = [...new Set(summary.skipped)];
    return summary;
  }

  return {
    syncOnce() {
      if (inflight) return inflight;
      if (passes.has(statePath)) return Promise.reject(new DriveMirrorError("busy"));
      passes.add(statePath);
      inflight = run().finally(() => { inflight = null; passes.delete(statePath); });
      return inflight;
    },
  };
}

function hasContent(file: DriveFile): file is ContentFile {
  return file.md5Checksum !== undefined && file.size !== undefined;
}

function matches(file: ContentFile, bytes: Uint8Array): boolean {
  return same(file, { md5: md5(bytes), size: String(bytes.byteLength) });
}

function same(file: ContentFile, local: { md5: string; size: string }): boolean {
  return file.md5Checksum === local.md5 && file.size === local.size;
}
