// Google sync: binds this PC to one Google account, joins that account's
// Drive folder through the mirror, and only then points the sync engines at
// the mirror folder. The mirror folder and its table are never deleted or
// recreated here; a missing or unreadable binding stops transfer for good.
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { createDriveClient, DriveClientError, type DriveClient } from "./drive-client.ts";
import { createDriveMirror, decodeDrivePath, DriveMirrorError, drivePathRule, type DriveHashes, type DriveMirrorSummary } from "./drive-mirror.ts";
import { readDriveOwnIds, type DriveOwnIds } from "./drive-own-ids.ts";
import { GoogleAccountError, type GoogleAccountStatus } from "./google-account.ts";
import { lateTick } from "./pc-wake.ts";
import { PROFILE_SYNC_WORKSPACE_FILE, readSyncOperations } from "./profile-sync.ts";
import { syncHold } from "./sync-hold.ts";
import { THREAD_SYNC_V2_CUTOVER_FILE } from "./thread-sync-v2-gate.ts";
import { SYNC_RELAY_FILE } from "./thread-sync-v2.ts";

export const GOOGLE_BINDING_FILE = "google-binding.json";
export const GOOGLE_MIRROR_DIR = "google-drive";
export const GOOGLE_TABLE_FILE = "google-drive-table.json";
const GOOGLE_KINDS_FILE = "google-drive-kinds.json";
// Written once the engines republished into the mirror; a ready PC without it (1.0.170) republishes on resume.
export const GOOGLE_REPUBLISHED_FILE = "google-drive-republished.json";
// The folder a Move copied from; never a binding or profile-sync.json field, which 1.0.170 reads strictly.
const GOOGLE_MOVE_FILE = "google-move.json";
const OTHER_WORKSPACE = "This Google account syncs other Wink data.";
const ISSUER = "https://accounts.google.com";
const PASS_MS = 30_000;
const REPUBLISH_MS = 1_000;
const FULL_MS = 5 * 60_000;
const FULL_MAX_MS = 30 * 60_000;
const OPERATION_FILE = /^changes\/\d+-(.+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\.(?:section-created-\d+|pick-[0-9a-f]{32})(?=\.json$))?\.(?:json|notes|paths|pin|style|look|trash|archive|room|photo)$/;

type GoogleSyncState = "unavailable" | "signed-out" | "ready" | "joining" | "syncing" | "up-to-date" | "offline" | "drive-full" | "needs-sign-in" | "blocked" | "other-account" | "folder" | "error";
export interface GoogleSyncStatus {
  state: GoogleSyncState;
  email: string | null;
  boundEmail: string | null;
  join: { first: boolean; pcs: number } | null;
  progress: { done: number; total: number } | null;
  /** Null before the first full transfer; Settings says "Synced" by it. */
  lastSyncAt: number | null;
  move?: true;
  problem?: string;
}

const bindingSchema = z.object({
  version: z.literal(1),
  spaceId: z.string().min(1),
  owner: z.object({ issuer: z.literal(ISSUER), sub: z.string().min(1) }).strict(),
  emailHint: z.string(),
  transport: z.literal("google-drive"),
  rootId: z.string().min(1).nullable(),
  mirrorPath: z.string().min(1),
  transportStatePath: z.string().min(1),
  workspaceId: z.string().min(1).nullable(),
  heldBots: z.array(z.string()),
  phase: z.enum(["joining", "ready"]),
}).strict();
export type GoogleBinding = z.infer<typeof bindingSchema>;
type BindingRead = { kind: "none" } | { kind: "ok"; binding: GoogleBinding } | { kind: "corrupt" };

interface GoogleSyncAccount {
  status(): GoogleAccountStatus;
  owner(): { sub: string; email: string } | null;
  getAccessToken(): Promise<string>;
  onSession(listener: () => void): () => void;
}

type Options = {
  dataDir: string;
  account: GoogleSyncAccount;
  /** The profile-sync folder; anything but the mirror folder is the old folder mode. */
  folder: () => string | null;
  /** Mints the engine identities the mirror needs, without pointing any engine at a folder. */
  prepare: () => void;
  /** Local bots nobody has talked to yet. */
  unusedBots: () => string[];
  /** Points the engines at the mirror folder with chats on and republishes what it lacks, unless a Move copied it all; returns the workspace id. */
  activate: (mirrorPath: string, move: boolean) => string;
  /** The engines are still writing what activate republished. */
  republishing?: () => boolean;
  kindsReady?: () => boolean;
  /** Pulls a chat whose peer head a pass just downloaded. */
  pull?: (threadId: string) => void | Promise<void>;
  catchingUp?: (threadId: string) => void;
  /** A pass just downloaded pictures/<name>. */
  picture?: (name: string) => void;
  /** A peer's presence record just landed in the local mirror. */
  device?: (path: string) => void;
  /** A pass just downloaded a peer's memory snapshot for that bot. */
  memory?: (botSyncId: string) => void;
  /** A pass uploaded files, so peers can pull now. */
  uploaded?: () => void;
  openThread?: () => string | null;
  ownIds?: () => DriveOwnIds;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
  passMs?: number;
};

const tableSchema = z.object({ binding: z.object({ rootId: z.string().min(1).nullable() }), files: z.record(z.string(), z.object({})) });
const retrySchema = z.object({ retryAfterMs: z.number().int().positive() });
const moveSchema = z.object({ from: z.string().min(1), at: z.number() }).strict();
const workspaceSchema = z.object({ workspaceId: z.string() });
const startSchema = z.object({ move: z.boolean().optional() });
type StartBody = z.infer<typeof startSchema>;
const samePath = (a: string, b: string) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

export function readGoogleBinding(dataDir: string): BindingRead {
  const path = join(dataDir, GOOGLE_BINDING_FILE);
  if (!existsSync(path)) return { kind: "none" };
  try {
    const parsed = bindingSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? { kind: "ok", binding: parsed.data } : { kind: "corrupt" };
  } catch {
    return { kind: "corrupt" };
  }
}

function writeGoogleBinding(dataDir: string, binding: GoogleBinding): void {
  writeFileAtomic(join(dataDir, GOOGLE_BINDING_FILE), `${JSON.stringify(bindingSchema.parse(binding), null, 2)}\n`, { mode: 0o600 });
}

async function mirrorFiles(dir: string, prefix = ""): Promise<string[]> {
  if (!existsSync(dir)) return [];
  await yieldLoop();
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await mirrorFiles(join(dir, entry.name), path));
    else if (entry.isFile() && !entry.name.endsWith(".tmp")) files.push(path);
  }
  return files;
}

function workspaceId(bytes: Buffer): string | null {
  try {
    return workspaceSchema.parse(JSON.parse(bytes.toString("utf8"))).workspaceId;
  } catch {
    return null;
  }
}

const peerHead = (path: string, ids: DriveOwnIds) => path.startsWith("threads-v2") && path.endsWith("/head.json") && drivePathRule(path, ids) === "peer" ? [path.split("/")[2]] : [];
/** The chat of updates another PC handed on; its head may have come long before. */
const peerRelay = (path: string) => path.startsWith("threads-v2") && SYNC_RELAY_FILE.test(path.split("/")[4]) ? [path.split("/")[2]] : [];
const peerMemory = (path: string, ids: DriveOwnIds) => path.startsWith("memory-v2") && drivePathRule(path, ids) === "peer" ? [path.split("/")[1]] : [];
const blocksJoin = (path: string) => path === PROFILE_SYNC_WORKSPACE_FILE || path.startsWith("changes/") || path.startsWith("devices/");

export function createGoogleSync(options: Options) {
  const { dataDir, account } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.warn(line));
  const passMs = options.passMs ?? PASS_MS;
  const statePath = join(dataDir, GOOGLE_TABLE_FILE);
  const republishedPath = join(dataDir, GOOGLE_REPUBLISHED_FILE);
  const movePath = join(dataDir, GOOGLE_MOVE_FILE);
  const client: DriveClient = createDriveClient({ getAccessToken: () => account.getAccessToken(), fetch: options.fetch });
  const ownIds = options.ownIds ?? (() => readDriveOwnIds(dataDir));
  const hashes: DriveHashes = new Map();
  let binding = readGoogleBinding(dataDir);
  let joinInfo: { sub: string; value: GoogleSyncStatus["join"]; problem?: string } | null = null;
  let lastSyncAt: number | null = null;
  let catching = false;
  let done = 0;
  let total = 0;
  let problem: "offline" | "error" | null = null;
  // Uploads wait for Drive space until uploadAt; downloads keep the normal pace.
  let fullStrikes = 0;
  let uploadAt = 0;
  let running: Promise<void> | null = null;
  // A kick that lands mid-pass may have written after that pass looked, so one more pass follows it, after any rate-limit wait.
  let again = false;
  let rateLimited = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let soon = false;
  let stopped = false;
  let chatFirst = true;
  let listed = false;
  // Listed, but not yet compared with the files here.
  let sorting = false;
  // Peer files the open-or-wake catch-up still lacks; null until its first listing.
  let behind: ReadonlySet<string> | null = null;
  const missing = new Map<string, number>();
  const missingByBot = new Map<string, number>();
  const pulling = new Map<string, number>();
  const importing = new Map<string, number>();
  const requested = new Set<{ threadId: string; botSyncId?: string; background: boolean; done(): void }>();
  function readyChats(passEnded = false): void {
    for (const chat of requested) {
      if (!passEnded) {
        if (!behind) continue;
        if (chat.botSyncId && lacks(chat.threadId)) delete chat.botSyncId;
        if (chat.botSyncId ? missingByBot.get(chat.botSyncId) : lacks(chat.threadId)) continue;
      }
      requested.delete(chat);
      chat.done();
    }
  }
  const lacks = (threadId: string) => Boolean(behind && missing.get(threadId));
  // Chats this pass brought handed-on updates for; one pull reads those and the head, once the pass lacks no file of the chat.
  const handedOn = new Set<string>();
  const rateLimit = { strikes: 0 };

  const mirrorPath = () => {
    const path = join(dataDir, GOOGLE_MIRROR_DIR);
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  syncHold.google(mirrorPath());
  function readMove(): z.infer<typeof moveSchema> | null {
    try {
      return moveSchema.parse(JSON.parse(readFileSync(movePath, "utf8")));
    } catch {
      return null;
    }
  }
  // A Move joins while the engines still write the folder it copies from.
  const moving = () => binding.kind === "ok" && binding.binding.phase === "joining" ? readMove() : null;
  const folderMode = () => {
    const folder = options.folder();
    if (!folder || samePath(folder, mirrorPath())) return false;
    const move = moving();
    return !move || !samePath(folder, move.from);
  };
  // A bound PC whose table is gone, or a table with no binding, must not be read as a fresh start.
  const lost = () => binding.kind === "corrupt"
    || (binding.kind === "none" && existsSync(statePath))
    || (binding.kind === "ok" && (!samePath(binding.binding.mirrorPath, mirrorPath()) || !samePath(binding.binding.transportStatePath, statePath)
      || (binding.binding.phase === "ready" && !existsSync(statePath))));

  function readTable(): z.infer<typeof tableSchema> | null {
    try {
      return tableSchema.parse(JSON.parse(readFileSync(statePath, "utf8")));
    } catch {
      return null;
    }
  }

  function progress(): GoogleSyncStatus["progress"] {
    // No total before a pass lists Drive; "0 of 0" would read as an empty account.
    if (!total) return null;
    return { done, total: Math.max(total, done) };
  }

  function status(): GoogleSyncStatus {
    const accountStatus = account.status();
    const owner = accountStatus.state === "pending" || accountStatus.state === "signed-out" ? null : account.owner();
    const bound = binding.kind === "ok" ? binding.binding : null;
    const base: GoogleSyncStatus = { state: "error", email: owner?.email ?? null, boundEmail: bound?.emailHint ?? null, join: null, progress: null, lastSyncAt };
    if (accountStatus.state === "unavailable") return { ...base, state: "unavailable" };
    if (folderMode()) {
      if (bound || lost() || accountStatus.state !== "signed-in" || !owner) return { ...base, state: "folder" };
      const preview = joinInfo?.sub === owner.sub ? joinInfo : null;
      const ready: GoogleSyncStatus = { ...base, state: "ready", join: preview?.value ?? null, move: true };
      if (preview?.problem) ready.problem = preview.problem;
      return ready;
    }
    if (lost()) return base;
    if (!owner) return { ...base, state: "signed-out" };
    if (bound && bound.owner.sub !== owner.sub) return { ...base, state: "other-account" };
    if (accountStatus.state === "needs-sign-in" || accountStatus.state === "blocked") return { ...base, state: accountStatus.state };
    if (!bound) return { ...base, state: "ready", join: joinInfo?.sub === owner.sub ? joinInfo.value : null };
    if (problem === "error") return base;
    if (bound.phase === "joining") {
      const joining: GoogleSyncStatus = fullStrikes ? { ...base, state: "drive-full" } : { ...base, state: "joining", progress: progress() };
      if (moving()) joining.move = true;
      return joining;
    }
    if (problem === "offline" || accountStatus.state === "offline") return { ...base, state: "offline" };
    if (fullStrikes) return { ...base, state: "drive-full" };
    if (catching || lastSyncAt === null) return { ...base, state: "syncing", progress: catching ? progress() : null };
    return { ...base, state: "up-to-date" };
  }

  /** False when Drive could not be read or, for a Move, holds another workspace. */
  async function preview(sub: string): Promise<boolean> {
    try {
      const [root] = await client.listRoots();
      if (!root) {
        joinInfo = { sub, value: { first: true, pcs: 0 } };
        return true;
      }
      const files = (await client.listChildren(root.id)).filter((file) => !file.trashed);
      const paths = files.map((file) => decodeDrivePath(file.name));
      const folder = options.folder();
      if (folderMode() && folder) {
        let ours: string | null = null;
        try {
          ours = workspaceId(readFileSync(join(folder, PROFILE_SYNC_WORKSPACE_FILE)));
        } catch {}
        for (const file of files.filter((file) => decodeDrivePath(file.name) === PROFILE_SYNC_WORKSPACE_FILE)) {
          if (!ours || workspaceId(await client.downloadFile(file.id, file.size)) !== ours) {
            joinInfo = { sub, value: null, problem: OTHER_WORKSPACE };
            return false;
          }
        }
      }
      const devices = new Set(paths.flatMap((path) => OPERATION_FILE.exec(path ?? "")?.[1] ?? []));
      joinInfo = { sub, value: { first: !paths.includes(PROFILE_SYNC_WORKSPACE_FILE), pcs: devices.size } };
      return true;
    } catch (error) {
      if (!(error instanceof GoogleAccountError)) log(`[google-sync] join preview failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  async function read(): Promise<GoogleSyncStatus> {
    const current = status();
    const owner = account.owner();
    if (current.state === "ready" && !current.join && owner) {
      await preview(owner.sub);
      return status();
    }
    return current;
  }

  function runnable(): GoogleBinding | null {
    if (stopped || binding.kind !== "ok" || lost() || folderMode()) return null;
    const accountStatus = account.status();
    if (accountStatus.state !== "signed-in" && accountStatus.state !== "offline") return null;
    return account.owner()?.sub === binding.binding.owner.sub ? binding.binding : null;
  }

  function schedule(ms: number): void {
    clearTimeout(timer);
    timer = undefined;
    soon = false;
    if (!runnable()) return;
    soon = ms === 0;
    const due = now() + ms;
    timer = setTimeout(() => {
      timer = undefined;
      soon = false;
      if (lateTick(due, ms, now())) {
        chatFirst = true;
        behind = null;
        listed = false;
        syncHold.google(mirrorPath());
      }
      void run(ms === passMs && !chatFirst && !catching && (options.kindsReady?.() ?? false));
    }, ms);
    timer.unref?.();
  }

  function activate(mirror: string, move = false): string {
    const workspaceId = options.activate(mirror, move);
    writeFileAtomic(republishedPath, `${JSON.stringify({ version: 1 })}\n`);
    return workspaceId;
  }

  /** Copies folder files the mirror lacks, plus this PC's own files when own is set; never writes the folder. */
  function copyFolder(from: string, mirror: string, own: boolean): void {
    const ids = ownIds();
    const walk = (dir: string, prefix: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(join(dir, entry.name), path);
          continue;
        }
        const rule = drivePathRule(path, ids);
        if (!entry.isFile() || rule === "ignore" || rule === "unknown") continue;
        const target = join(mirror, ...path.split("/"));
        if (existsSync(target) && !(own && rule === "own")) continue;
        const temp = `${target}.${randomUUID()}.tmp`;
        mkdirSync(dirname(target), { recursive: true });
        try {
          copyFileSync(join(dir, entry.name), temp);
          renameSync(temp, target);
        } catch (error) {
          rmSync(temp, { force: true });
          // The engines may replace or remove a file between the listing and the copy.
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
      }
    };
    walk(from, "");
  }

  function finishJoin(bound: GoogleBinding): void {
    const ops = readSyncOperations(bound.mirrorPath).operations;
    const heldBots = ops.some((op) => op.entity === "bot") ? options.unusedBots() : [];
    // Holds must be on disk before the engines can publish.
    const holding = { ...bound, heldBots };
    writeGoogleBinding(dataDir, holding);
    binding = { kind: "ok", binding: holding };
    const move = readMove();
    // Same tick as activate: what the folder gained during the join, and this PC's newest own files.
    if (move) copyFolder(move.from, bound.mirrorPath, true);
    const workspaceId = activate(bound.mirrorPath, !!move);
    const ready: GoogleBinding = { ...holding, phase: "ready", rootId: readTable()?.binding.rootId ?? null, workspaceId };
    writeGoogleBinding(dataDir, ready);
    binding = { kind: "ok", binding: ready };
  }

  function pull(threadId: string): void {
    handedOn.delete(threadId);
    const pulled = options.pull?.(threadId);
    if (!pulled) return;
    const counts = chatFirst ? [importing, pulling] : [importing];
    for (const count of counts) count.set(threadId, (count.get(threadId) ?? 0) + 1);
    void pulled.finally(() => {
      for (const count of counts) {
        const left = (count.get(threadId) ?? 1) - 1;
        if (left) count.set(threadId, left);
        else count.delete(threadId);
      }
      syncHold.wake();
    });
  }

  async function pass(bound: GoogleBinding, quiet: boolean): Promise<number> {
    const owner = { issuer: ISSUER, sub: bound.owner.sub } as const;
    let summary: DriveMirrorSummary;
    let ids: DriveOwnIds;
    // A republish that ends mid-pass may have written files after the scan.
    const busy = options.republishing?.() ?? false;
    const uploads = now() >= uploadAt;
    try {
      options.prepare();
      if (catching && !total) {
        const [root] = await client.listRoots();
        const remote = root ? (await client.listChildren(root.id)).flatMap((file) => decodeDrivePath(file.name) ?? []) : [];
        total = new Set([...remote, ...await mirrorFiles(bound.mirrorPath)]).size;
      }
      ids = ownIds();
      summary = await createDriveMirror({
        owner, mirrorPath: bound.mirrorPath, statePath, ownIds: ids, client, now, uploads, hashes, rateLimit, chatFirst, bulk: bound.phase === "ready",
        kindsPath: join(dataDir, GOOGLE_KINDS_FILE), allowKindRescan: quiet && bound.phase === "ready" && !busy,
        openThread: chatFirst ? options.openThread?.() : null,
        progress: catching ? count => { done = count; } : undefined,
        preferred: chatFirst ? () => [...requested].findLast(chat => !chat.background) : undefined,
        behind: (paths, done, refused) => {
          behind = paths;
          sorting = false;
          if (!done) { missing.clear(); missingByBot.clear(); }
          for (const path of done ? [done] : paths) {
            if (!path.startsWith("threads-v2")) continue;
            const [, bot, thread] = path.split("/");
            missing.set(thread, (missing.get(thread) ?? 0) + (done ? -1 : 1));
            missingByBot.set(bot, (missingByBot.get(bot) ?? 0) + (done ? -1 : 1));
          }
          if (bound.phase === "ready") readyChats();
          const threadId = done?.startsWith("threads-v2") && done.split("/")[2];
          if (!threadId) return;
          if (refused) syncHold.refused(bound.mirrorPath, threadId);
          if (lacks(threadId)) return;
          if (handedOn.has(threadId)) pull(threadId);
          syncHold.wake();
        },
        listed: (files) => {
          sorting = listed = !!files && !!runnable();
          if (files && listed) syncHold.feed(bound.mirrorPath, files, ids);
        },
        downloaded: (path) => {
          if (path.startsWith("pictures/")) options.picture?.(path.slice("pictures/".length));
          if (path.startsWith("devices/")) options.device?.(join(bound.mirrorPath, path));
          if (bound.phase !== "ready") return;
          for (const botSyncId of peerMemory(path, ids)) options.memory?.(botSyncId);
          for (const threadId of peerRelay(path)) handedOn.add(threadId);
          for (const threadId of peerHead(path, ids)) if (!handedOn.has(threadId)) pull(threadId);
        },
      }).syncOnce().finally(() => {
        for (const threadId of handedOn) pull(threadId);
      });
    } catch (error) {
      listed = false;
      const offline = error instanceof GoogleAccountError || (error instanceof DriveClientError && (error.status === 0 || error.status >= 500 || error.status === 429));
      problem = offline ? "offline" : "error";
      if (!offline) log(`[google-sync] pass stopped: ${error instanceof DriveMirrorError ? error.problem : error instanceof Error ? error.message : String(error)}`);
      return passMs;
    }
    problem = null;
    if (summary.uploaded.length) options.uploaded?.();
    if (summary.retryAfterMs !== null) listed = false;
    else if (bound.phase === "ready" && !summary.failed.some(path => path.startsWith("threads-v2"))) chatFirst = false;
    if (!summary.driveFull) {
      fullStrikes = 0;
      uploadAt = 0;
    } else if (uploads) {
      uploadAt = now() + Math.min(FULL_MAX_MS, FULL_MS * 2 ** fullStrikes);
      fullStrikes = Math.min(fullStrikes + 1, 3);
    }
    const moved = summary.uploaded.length + summary.downloaded.length;
    // A rate-limited pass stops early, so moving nothing does not mean the mirror caught up.
    const retry = retrySchema.safeParse(summary);
    if (bound.phase === "joining" && moved === 0 && !retry.success && !summary.driveFull && !summary.failed.some(blocksJoin)) {
      finishJoin(bound);
      catching = true;
      total = 0;
      return 0;
    }
    const republishing = busy || (options.republishing?.() ?? false);
    const maintenance = summary.kindRescan && summary.failed.length === 0 && !retry.success;
    catching = (!maintenance && moved > 0) || summary.failed.length > 0 || retry.success || republishing;
    if (!catching) total = 0;
    if (!catching && !summary.driveFull) lastSyncAt = now();
    rateLimited = retry.success;
    if (retry.success) return retry.data.retryAfterMs;
    return !maintenance && moved > 0 ? 0 : republishing ? REPUBLISH_MS : passMs;
  }

  const kick = () => {
    if (running) again = true;
    return run(false);
  };

  function run(quiet: boolean): Promise<void> {
    if (running) return running;
    const bound = runnable();
    if (!bound) {
      listed = false;
      readyChats(true);
      syncHold.google(mirrorPath());
      schedule(0);
      return Promise.resolve();
    }
    clearTimeout(timer);
    timer = undefined;
    soon = false;
    running = (async () => {
      let delay = passMs;
      rateLimited = false;
      try {
        delay = await pass(bound, quiet);
      } catch (error) {
        listed = false;
        problem = "error";
        log(`[google-sync] pass failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!listed) behind = null;
      if (bound.phase === "ready") readyChats(true);
      sorting = false;
      syncHold.wake();
      running = null;
      schedule(again && !rateLimited ? 0 : delay);
      again = false;
    })();
    return running;
  }

  async function start({ move = false }: { move?: boolean } = {}): Promise<{ status: number; body: GoogleSyncStatus }> {
    const current = await read();
    const owner = account.owner();
    const from = options.folder();
    if (current.state !== "ready" || !owner || binding.kind !== "none" || move !== folderMode()) return { status: 409, body: status() };
    const dir = join(dataDir, GOOGLE_MIRROR_DIR);
    if (move && from) {
      options.prepare();
      if (!await preview(owner.sub)) return { status: 409, body: status() };
      mkdirSync(dir, { recursive: true });
      copyFolder(from, realpathSync(dir), false);
      writeFileAtomic(movePath, `${JSON.stringify({ from, at: now() })}\n`);
    } else rmSync(movePath, { force: true });
    mkdirSync(dir, { recursive: true });
    const joining: GoogleBinding = {
      version: 1, spaceId: randomUUID(), owner: { issuer: ISSUER, sub: owner.sub }, emailHint: owner.email, transport: "google-drive",
      rootId: null, mirrorPath: realpathSync(dir), transportStatePath: statePath, workspaceId: null, heldBots: [], phase: "joining",
    };
    writeGoogleBinding(dataDir, joining);
    binding = { kind: "ok", binding: joining };
    catching = true;
    total = 0;
    void kick();
    return { status: 200, body: status() };
  }

  // An install that ever had a chat writer may be a copy still sharing it, so it keeps Start.
  async function autoStart(): Promise<void> {
    if (existsSync(join(dataDir, THREAD_SYNC_V2_CUTOVER_FILE))) return;
    const current = await read();
    if (current.state === "ready" && current.join && !current.join.first && !current.move && !current.problem) await start();
  }
  let starting: Promise<void> = Promise.resolve();
  let signedIn = account.status().state === "pending" ? undefined : (account.owner()?.sub ?? null);

  const catchUp = () => chatFirst && binding.kind === "ok" && binding.binding.phase === "ready" && runnable() !== null;

  const unsubscribe = account.onSession(() => {
    // A restored boot session or a repeat push of the same account is not a sign-in.
    const was = signedIn;
    signedIn = account.owner()?.sub ?? null;
    if (was !== undefined && signedIn && signedIn !== was) {
      starting = autoStart().catch((error) => log(`[google-sync] auto start failed: ${error instanceof Error ? error.message : String(error)}`));
    }
    listed = false;
    behind = null;
    readyChats(true);
    syncHold.google(mirrorPath());
    catching = runnable() !== null;
    total = 0;
    problem = null;
    void kick();
  });
  if (binding.kind === "corrupt") log("[google-sync] google-binding.json is unreadable; Google sync is paused");

  return {
    status,
    /** Waits for an auto start the last sign-in began, so Settings never offers Start for it. */
    read: async () => {
      await starting;
      return read();
    },
    start,
    kick,
    /** Whether Drive still has files of this chat for this PC, or their import runs; undefined for a folder Drive sync does not keep. */
    arriving: (folder: string, threadId: string) => binding.kind !== "ok" || !samePath(folder, binding.binding.mirrorPath) ? undefined
      : listed && (sorting || lacks(threadId) || handedOn.has(threadId) || importing.has(threadId)),
    canWait(folder: string): boolean {
      return binding.kind !== "ok" || !samePath(folder, binding.binding.mirrorPath) || listed;
    },
    /** A send waits only for files Drive listed; a background pull also waits for the listing. */
    fetchChat(threadId: string, botSyncId?: string, background = false): Promise<void> | undefined {
      if (!catchUp() || !(running || (background && soon))) return;
      if (behind ? !lacks(threadId) && !(botSyncId && missingByBot.get(botSyncId)) : !background) return;
      return new Promise<void>((done) => {
        const chat = { threadId, botSyncId, background, done };
        requested.add(chat);
        readyChats();
        if (!background && requested.has(chat)) options.catchingUp?.(threadId);
      });
    },
    /** Another PC uploaded: one pass now, or one more after the running one. A rate-limit wait stands. */
    poked(): void {
      if (rateLimited) return;
      void kick();
    },
    /** Settles once no pass is running or due right away. */
    idle: async () => { while (running || soon) await (running ?? new Promise((done) => setTimeout(done, 1))); },
    /** Null while the catch-up has not listed Drive yet. */
    catchingUp(threadId: string): boolean | null {
      if (pulling.has(threadId) && runnable()) return true;
      if (!catchUp()) return false;
      return handedOn.has(threadId) || behind && (lacks(threadId) || [...requested].some(chat => !chat.background && chat.threadId === threadId));
    },
    /** False while this PC's copy of that PC's presence record may be stale. */
    deviceKnown: (deviceId: string) => !catchUp() || (behind !== null && !behind.has(`devices/${deviceId}.json`)),
    /** The account the Google mirror at folder belongs to; undefined for a folder Drive sync does not keep. */
    mirrorOwner: (folder: string | null) =>
      binding.kind === "ok" && folder !== null && samePath(folder, binding.binding.mirrorPath) ? binding.binding.owner.sub : undefined,
    /** The mirror a join is filling, before the engines point at it. */
    joinMirror: () => runnable()?.phase === "joining" ? mirrorPath() : null,
    held: (botId: string) => binding.kind === "ok" && binding.binding.heldBots.includes(botId),
    /** A bound, ready PC whose engines lost the mirror folder, or never republished into it, points them back at it. */
    resume(): void {
      const bound = binding.kind === "ok" ? binding.binding : null;
      if (bound?.phase === "ready" && !lost() && !folderMode() && (!options.folder() || !existsSync(republishedPath))) activate(bound.mirrorPath);
      catching = runnable() !== null;
      chatFirst = true;
      behind = null;
      listed = false;
      syncHold.google(mirrorPath());
      void kick();
    },
    stop(): void {
      stopped = true;
      listed = false;
      readyChats(true);
      syncHold.google(mirrorPath());
      soon = false;
      unsubscribe();
      clearTimeout(timer);
    },
  };
}
export type GoogleSync = ReturnType<typeof createGoogleSync>;

/** Signed-in phones may read status; starting sync requires the desktop bearer. */
export async function googleSyncRoute(
  method: string, path: string, caller: { relay: boolean; bearerOk: boolean; phoneSession?: boolean; remoteCookie?: boolean }, sync: Pick<GoogleSync, "read" | "start">, body: () => Promise<StartBody> = async () => ({}),
) {
  if (path !== "/api/google-sync" && path !== "/api/google-sync/start") return null;
  if (caller.relay ? !caller.phoneSession : !(caller.bearerOk || caller.remoteCookie)) return { status: 404, body: { error: "not found" } };
  if (method === "GET" && path === "/api/google-sync") return { status: 200, body: await sync.read() };
  if (caller.relay || !caller.bearerOk) return { status: 404, body: { error: "not found" } };
  if (method === "POST" && path === "/api/google-sync/start") {
    const parsed = startSchema.safeParse(await body());
    return parsed.success ? sync.start(parsed.data) : { status: 400, body: { error: "invalid body" } };
  }
  return { status: 405, body: { error: "method not allowed" } };
}
