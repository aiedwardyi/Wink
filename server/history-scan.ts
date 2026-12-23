// Loaded only in the low-priority child. Never import the server or its stores here.
import { createHash, type Hash } from "node:crypto";
import fs, {
  closeSync, fstatSync, lstatSync, readFileSync, readdirSync, realpathSync, type BigIntStats,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import { dayOf, decode, keyOf, parser, sessionKey, type Engine, type Transcript } from "./history-readers.ts";
import type { EarlierReplies } from "./reply-activity.ts";

export interface ScanInput {
  dataDir: string;
  home: string;
  claudeHome?: string;
  codexHome?: string;
  userData?: string;
  cutoff: number;
  owned: string[];
}

type Stamp = { identity: string; size: number; mtime: string; ctime?: string };
type Entry = Transcript & Stamp & { engine: Engine; checkpoint: number; prefix: string; digest?: string };
type Cache = { version: number; cutoff: number; files: Record<string, Entry>; vetoed?: string[] };
const VERSION = 2;

function load(path: string, cutoff: number): Cache {
  try {
    const cache: Cache = JSON.parse(readFileSync(path, "utf8"));
    if (cache.version === VERSION && cache.files && Number.isSafeInteger(cache.cutoff) && cache.cutoff >= cutoff) return cache;
  } catch { /* First scan or interrupted upgrade. */ }
  return { version: VERSION, cutoff, files: {} };
}

function list(path: string) {
  try {
    if (lstatSync(path).isDirectory()) return readdirSync(path);
  } catch { /* Missing or inaccessible directory. Keep its previous contribution. */ }
  return [];
}

function homes(input: ScanInput, folder: string, override?: string) {
  const roots = new Set<string>();
  for (const home of [join(input.home, folder), override]) {
    if (!home || !isAbsolute(home) || /^[/\\]{2}/.test(home)) continue;
    try {
      const path = resolve(home);
      const real = realpathSync.native(path);
      if (relative(real, path) || !lstatSync(path).isDirectory()) continue;
      const managed = [input.dataDir, join(input.home, ".orbit"), join(input.home, ".openmausbot")];
      if (managed.some(dir => {
        const rel = relative(resolve(dir), real);
        return !rel || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
      })) continue;
      roots.add(real);
    } catch { /* Optional CLI home. */ }
  }
  return roots;
}

function* discover(input: ScanInput): Generator<[Engine, string]> {
  for (const home of homes(input, ".claude", input.claudeHome)) {
    const projects = join(home, "projects");
    for (const name of list(projects)) {
      const project = join(projects, name);
      for (const file of list(project)) {
        if (/^[\w-]+\.jsonl$/.test(file) && !/^(?:history|session_index|credentials?|auth|secrets?|tokens?)\./i.test(file))
          yield ["claudeAgent", join(project, file)];
      }
    }
  }
  for (const home of homes(input, ".codex", input.codexHome)) {
    for (const folder of ["sessions", "archived_sessions"]) {
      const root = join(home, folder);
      const dirs = folder === "archived_sessions" ? [root] : [];
      for (const year of list(root).filter(name => /^\d{4}$/.test(name))) {
        for (const month of list(join(root, year)).filter(name => /^\d\d$/.test(name))) {
          const parent = join(root, year, month);
          for (const day of list(parent)) if (/^\d\d$/.test(day)) dirs.push(join(parent, day));
        }
      }
      for (const dir of dirs) {
        for (const file of list(dir)) if (/^rollout-[\w.-]+\.jsonl$/.test(file)) yield ["codex", join(dir, file)];
      }
    }
  }
}

const stamp = (stat: BigIntStats): Stamp => ({
  identity: keyOf([stat.dev, stat.ino, stat.birthtimeNs].join(":")), size: Number(stat.size), mtime: String(stat.mtimeNs),
  // A coarse change time can hide a rewrite that restores mtime.
  ctime: stat.ctimeNs > 0n && stat.ctimeNs % 1_000_000n !== 0n ? String(stat.ctimeNs) : undefined,
});
function sameFile(a: Stamp, b: Stamp) {
  return a.identity === b.identity && a.size === b.size && a.mtime === b.mtime;
}
function sameStamp(a: Stamp, b: Stamp) {
  return sameFile(a, b) && a.ctime === b.ctime;
}
const plain = (info: BigIntStats) => info.isFile() && info.nlink === 1n;
const MAX_LINE = 8 * 1024 * 1024;

function* chunks(fd: number, offset: number, size: number) {
  const chunk = Buffer.allocUnsafe(256 * 1024);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (offset < size) {
    const n = fs.readSync(fd, chunk, 0, Math.min(size - offset, chunk.length), offset);
    if (!n) throw new Error("truncated");
    yield chunk.subarray(0, n);
    offset += n;
    if (offset < size) Atomics.wait(pause, 0, 0, 2);
  }
}

// Bounded even on a multi-GB file without newlines. Offsets address bytes, not UTF-16 characters.
function lines(fd: number, state: Entry, cutoff: number, hash: Hash) {
  const visit = parser(state.engine, state, cutoff);
  let offset = state.offset;
  let start = offset;
  let pieces: Buffer[] = [];
  for (const bytes of chunks(fd, offset, state.size)) {
    let pos = 0;
    for (;;) {
      const next = bytes.indexOf(10, pos);
      if (next === -1) break;
      const part = bytes.subarray(pos, next);
      const end = offset + next + 1;
      visit(end - start > MAX_LINE ? null : decode(pieces.length ? Buffer.concat([...pieces, part]) : part), end);
      if (state.offset === end) state.checkpoint = start;
      start = end;
      pieces = [];
      pos = next + 1;
    }
    // Snapshot only through the last closed turn. The remaining bytes will be replayed.
    const closed = Math.max(0, state.offset - offset);
    if (closed) state.prefix = hash.update(bytes.subarray(0, closed)).copy().digest("base64url");
    hash.update(bytes.subarray(closed));
    offset += bytes.length;
    if (pos < bytes.length && offset - start <= MAX_LINE) pieces.push(Buffer.from(bytes.subarray(pos)));
  }
  // Ownership metadata can follow the last closed turn.
  state.digest = hash.digest("base64url");
}

function unchanged(fd: number, prior: Entry, info: Stamp) {
  if (!sameFile(prior, info)) return;
  if (info.ctime && info.ctime === prior.ctime) return prior;
  const expected = prior.digest ?? (prior.offset === info.size ? prior.prefix : undefined);
  if (!expected) return;
  const hash = createHash("sha256");
  for (const bytes of chunks(fd, 0, info.size)) hash.update(bytes);
  if (hash.digest("base64url") === expected) return prior.ctime === info.ctime ? prior : { ...prior, ...info };
}

function appended(fd: number, prior: Entry, info: Stamp) {
  if (prior.veto || !prior.offset || prior.size >= info.size || prior.identity !== info.identity) return;
  // Reject shifted records before streaming the full prefix, which can be several GB.
  const length = prior.offset - prior.checkpoint;
  if (length <= 0 || length > MAX_LINE) return;
  const last = Buffer.allocUnsafe(length);
  if (fs.readSync(fd, last, 0, length, prior.checkpoint) !== length || last.indexOf(10) !== length - 1) return;
  const hash = createHash("sha256");
  for (const bytes of chunks(fd, 0, prior.checkpoint)) hash.update(bytes);
  if (hash.update(last).copy().digest("base64url") === prior.prefix) return hash;
}

function read(path: string, engine: Engine, prior: Entry | undefined, cutoff: number) {
  const stat = lstatSync(path, { bigint: true });
  if (!plain(stat)) return prior;
  const info = stamp(stat);
  const fd = fs.openSync(path, "r");
  try {
    const stable = () => {
      const current = fstatSync(fd, { bigint: true });
      return plain(current) && sameStamp(info, stamp(current));
    };
    if (!stable()) return prior;
    const cached = prior && unchanged(fd, prior, info);
    if (cached) return cached;
    const hash = prior && appended(fd, prior, info);
    const state: Entry = prior && hash
      ? { ...prior, ...info, replies: [...prior.replies] }
      : { ...info, engine, session: "", veto: false, replies: [], offset: 0, checkpoint: 0, prefix: "" };
    lines(fd, state, cutoff, hash ?? createHash("sha256"));
    if (state.veto) state.replies = [];
    return stable() && sameStamp(info, stamp(lstatSync(path, { bigint: true }))) ? state : prior;
  } finally {
    closeSync(fd);
  }
}

function paneKeys(userData?: string): string[] {
  if (!userData) return [];
  return ["pane-runs.json", "closed-pane-runs.json"].flatMap(name => {
    try {
      const runs = z.array(z.object({ session: z.object({ nativeId: z.string().nullish() }).nullish() }))
        .parse(JSON.parse(readFileSync(join(userData, name), "utf8")));
      return runs.flatMap(run => run.session?.nativeId ? [sessionKey(run.session.nativeId)] : []);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
      throw error;
    }
  });
}

export function scanHistory(input: ScanInput): EarlierReplies[] {
  const path = join(input.dataDir, "history-cache.json");
  // Only a real boundary change may prune the cache. A temporary clock
  // rollback affects which replies we show, even if the source is now gone.
  const { cutoff } = input;
  const now = Date.now();
  const cache = load(path, cutoff);
  const owned = new Set([...input.owned, ...paneKeys(input.userData)]);
  const vetoed = new Set(cache.vetoed);
  let changed = cache.cutoff !== cutoff;
  // Absent files stay in the inventory. Replace each changed file as a unit.
  for (const [engine, file] of discover(input)) {
    const key = keyOf(file);
    const prior = cache.files[key];
    try {
      const next = read(file, engine, prior, cutoff);
      if (next && prior !== next) {
        // A rebuild can replace the last copy of an excluded session. Keep
        // its hashed key independently of the file that used to contain it.
        if (prior?.veto && prior.session) vetoed.add(prior.session);
        cache.files[key] = next;
        changed = true;
      }
    } catch { /* A rotating or locked log can be retried at the next idle scan. */ }
  }
  const entries = Object.values(cache.files);
  for (const entry of entries) if (entry.veto) owned.add(entry.session);
  const seen = new Set<string>();
  const sums = new Map<string, EarlierReplies>();
  for (const entry of entries) {
    const { engine, session } = entry;
    if (!session || !(engine === "claudeAgent" || engine === "codex")) continue;
    if ((owned.has(session) || vetoed.has(session)) && !entry.veto) {
      entry.veto = true;
      entry.replies = [];
      changed = true;
      continue;
    }
    if (entry.veto) continue;
    if (cutoff < cache.cutoff) entry.replies = entry.replies.filter(([, at]) => at < cutoff);
    for (const [id, at] of entry.replies) {
      if (at >= now || seen.has(id)) continue;
      seen.add(id);
      const day = dayOf(at);
      const key = engine + day;
      const row = sums.get(key) ?? { engine, day, count: 0 };
      row.count++;
      sums.set(key, row);
    }
  }
  cache.cutoff = cutoff;
  if (changed) {
    if (vetoed.size) cache.vetoed = [...vetoed];
    writeFileAtomic(path, JSON.stringify(cache), { mode: 0o600 });
  }
  return [...sums.values()];
}
