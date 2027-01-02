import { resolve } from "node:path";

import { steadyNow } from "../shared/steady-time.ts";
import type { DriveFile } from "./drive-client.ts";
import { drivePathRule } from "./drive-mirror.ts";
import type { DriveOwnIds } from "./drive-own-ids.ts";
import { withMessageTransaction } from "./message-db.ts";
import type { SyncApplyResult, SyncScope } from "./thread-sync-v2.ts";

const HOLD_MS = 10_000;
const folderKey = (folder: string) => process.platform === "win32" ? resolve(folder).toLowerCase() : resolve(folder);
const threadFor = (path: string) => /^threads-v2(?: \([1-9]\d*\))?\/[^/]+\/([^/]+)\/[^/]+\/head\.json$/.exec(path)?.[1];

const pending = new Map<string, Map<string, string>>();
const applied = new Map<string, Map<string, string>>();
// Heads that build on updates no file here holds, or whose file Drive refused.
const gaps = new Map<string, Map<string, string>>();
const google = new Map<string, boolean>();
const delivered = new Map<string, { folder: string; behind: boolean }>();
const peers = new Map<string, Map<string, { feed?: string; pull?: string }>>();
const released = new Set<string>();
// Chats whose files are here, but whose import a running turn put off.
const deferred = new Set<string>();
const groups = new Set<{ threadId: string; until: number | "caught-up"; done(): void }>();
let waiting: Array<{ threadId: string; until: number | "caught-up" }> = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let drain = () => {};
let enabled = () => true;
let arriving = (_folder: string, _threadId: string): boolean | undefined => true;
let waking = false;

function listed(folder: string, threadId: string): boolean {
  return [...pending.get(folder)?.keys() ?? []].some((path) => threadFor(path) === threadId && (deferred.has(threadId) || arriving(folder, threadId)));
}

/** "unasked": lines are missing in a folder Wink cannot ask what still comes. */
function behind(threadId: string): boolean | "unasked" | undefined {
  if (!enabled()) return false;
  for (const folder of pending.keys()) if (listed(folder, threadId)) return true;
  const local = delivered.get(threadId);
  if (!local) return peers.has(threadId) ? false : undefined;
  return google.get(local.folder) !== false && local.behind && (arriving(local.folder, threadId) ?? "unasked");
}

function notePeer(threadId: string, path: string, source: "feed" | "pull", hash: string): void {
  const heads = peers.get(threadId) ?? new Map<string, { feed?: string; pull?: string }>();
  const state = heads.get(path) ?? {};
  if (state.feed !== hash && state.pull !== hash) released.delete(threadId);
  state[source] = hash;
  heads.set(path, state);
  peers.set(threadId, heads);
}

function release(threadId: string): void {
  if (behind(threadId)) released.add(threadId);
  wake();
}

function schedule(): void {
  clearTimeout(timer);
  const now = steadyNow();
  const next = Math.min(...[...waiting, ...groups].flatMap(({ until }) => until !== "caught-up" && until > now ? [until] : []));
  if (!Number.isFinite(next)) return;
  timer = setTimeout(() => {
    for (const { threadId, until } of [...waiting, ...groups]) if (until === next) release(threadId);
    schedule();
  }, next - now);
  timer.unref?.();
}

function wake(): void {
  for (const group of groups) {
    if (syncHold.waiting(group.threadId, group.until)) continue;
    groups.delete(group);
    group.done();
  }
  if (!waiting.length || waking) return;
  waking = true;
  queueMicrotask(() => {
    waking = false;
    drain();
  });
}

export const syncHold = {
  initialize(onDrain: () => void, isEnabled = () => true, isArriving = (_folder: string, _threadId: string): boolean | undefined => true): void {
    drain = onDrain;
    enabled = isEnabled;
    arriving = isArriving;
  },
  wake,
  watch(held: typeof waiting): void {
    waiting = held;
    schedule();
  },
  google(folder: string): void {
    const key = folderKey(folder);
    google.set(key, false);
    pending.delete(key);
    wake();
  },
  /** Drive refused a file of this chat, so what else still comes decides. */
  refused(folder: string, threadId: string): void {
    const key = folderKey(folder);
    const short = gaps.get(key) ?? new Map<string, string>();
    for (const [path, hash] of pending.get(key) ?? []) if (threadFor(path) === threadId) short.set(path, hash);
    gaps.set(key, short);
  },
  feed(folder: string, files: ReadonlyMap<string, readonly DriveFile[]> | null, ids: DriveOwnIds): void {
    const key = folderKey(folder);
    if (!files) return this.google(folder);
    google.set(key, true);
    const heads = pending.get(key) ?? new Map<string, string>();
    let cleared = false;
    for (const [path, copies] of files) {
      const threadId = threadFor(path);
      if (!threadId || drivePathRule(path, ids) !== "peer") continue;
      const file = [...copies].sort((a, b) => Date.parse(b.modifiedTime) - Date.parse(a.modifiedTime) || Date.parse(b.createdTime) - Date.parse(a.createdTime) || a.id.localeCompare(b.id))[0];
      if (!file?.md5Checksum) continue;
      notePeer(threadId, `${key}/${path}`, "feed", file.md5Checksum);
      if (applied.get(key)?.get(path) === file.md5Checksum) cleared = heads.delete(path) || cleared;
      else heads.set(path, file.md5Checksum);
    }
    pending.set(key, heads);
    if (cleared) wake();
  },
  defer(threadId: string): void {
    deferred.add(threadId);
  },
  /** Returns the updates of each writer this PC has applied. */
  pulled(folder: string, scope: SyncScope, heads: SyncApplyResult["heads"] = []): Map<string, number> {
    const key = folderKey(folder);
    const hashes = applied.get(key) ?? new Map<string, string>();
    const seen = withMessageTransaction((db) => new Map(db.prepare("SELECT writer, seq FROM sync_v2_progress WHERE thread = ?")
      .all(scope.threadId).map((row) => [String(row.writer), Number(row.seq)])));
    let ahead = false;
    for (const head of heads) {
      // A listed head this pull refused waits again, unless an earlier pull applied these bytes.
      if (head.refused) {
        if (hashes.get(head.path) !== head.hash && peers.get(scope.threadId)?.get(`${key}/${head.path}`)?.feed === head.hash) pending.get(key)?.set(head.path, head.hash);
        continue;
      }
      notePeer(scope.threadId, `${key}/${head.path}`, "pull", head.hash);
      const unmet = head.lastSeq > (seen.get(head.writer) ?? 0)
        || Object.entries(head.seen).some(([peer, seq]) => seq > (seen.get(peer) ?? 0));
      if (unmet) {
        ahead = true;
        const short = gaps.get(key) ?? new Map<string, string>();
        gaps.set(key, short.set(head.path, head.hash));
        continue;
      }
      // An older copy clears its listing but, as on base, is never applied.
      if (!head.older) hashes.set(head.path, head.hash);
      if (pending.get(key)?.get(head.path) === head.hash) pending.get(key)!.delete(head.path);
    }
    applied.set(key, hashes);
    deferred.delete(scope.threadId);
    delivered.set(scope.threadId, { folder: key, behind: ahead });
    wake();
    return seen;
  },
  until(threadId: string): number | "caught-up" | undefined {
    const missing = !released.has(threadId) && behind(threadId);
    return missing === "unasked" ? steadyNow() + HOLD_MS : missing ? "caught-up" : undefined;
  },
  release,
  async settle(threadId: string): Promise<void> {
    const until = syncHold.until(threadId);
    if (until !== undefined) await new Promise<void>((done) => {
      groups.add({ threadId, until, done });
      schedule();
    });
  },
  waiting(threadId: string, until?: number | "caught-up"): boolean {
    return until !== undefined && (until === "caught-up" || until > steadyNow()) && !released.has(threadId) && behind(threadId) !== false;
  },
  reset(): void {
    clearTimeout(timer);
    waiting = [];
    groups.clear();
    pending.clear();
    applied.clear();
    gaps.clear();
    delivered.clear();
    google.clear();
    peers.clear();
    released.clear();
    deferred.clear();
    drain = () => {};
    enabled = () => true;
    arriving = () => true;
  },
};
