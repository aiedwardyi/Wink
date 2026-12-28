import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { checkoutIds, checkoutPaths, checkoutProof, ignoredFile, ignoredFiles, indexState, verifiedRemoval } from "./pane-cleanup-git.mjs";
import { forgetMissing, primaryRoot, refreshUnwatched, resolveLink, scanPackages } from "./pane-cleanup-links.mjs";
import { firstLook, heldOpen, listOnce, lookAhead } from "./pane-cleanup-press.mjs";
import { processInUse } from "./pane-cleanup-procs.mjs";
import { matchesScratch, scratchMarks, scratchRepoReason, scratchStore } from "./pane-cleanup-scratch.mjs";
import { createWorkerPeak } from "./worker-peak.mjs";

const DAY_MS = 24 * 60 * 60_000;
const SWEEP_MS = 6 * 60 * 60_000;
const FOLLOW_MS = 10 * 60_000;
const NICK_RE = /^[A-Z0-9][A-Z0-9-]{0,63}$/;
const KEEP_RE = /^(?:rel-|nm-)|^(?:relay-deploy|release-gate)$/i;
const BACKUP_RE = /^\.pane-cleanup-/i;
const BACKUP_NAME_RE = /^\.pane-cleanup-[a-z0-9]{6}(-discard)?$/i;
const PROBE_RE = /^\.pane-cleanup-probe-[0-9a-f]{12}-(.+)$/;
const MODULES = "node_modules";
const RECHECK = new Set(["dirty", "unpushed", "ignored", "remove error"]);
// Ignored output a build makes again; any other ignored file may be the only copy of user data.
const REBUILT_RE = /^(?:node_modules|dist(?:-[\w-]+)?|build|coverage|\.next|\.nuxt|\.vite|\.turbo|\.cache|\.parcel-cache|test-results|playwright-report|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|next-env\.d\.ts|.*\.tsbuildinfo)$/;
const SETTLE_MS = 50;
// How long a press waits after a pane was closed on purpose. An exit or a restart proves no job done, and only Windows shows that no program has a folder open, so those wait the day.
const PRESS_QUIET_MS = 10 * 60_000;
const hurried = (context) => context.press && process.platform === "win32";
// A size older than this is measured again when Settings asks.
const MEASURE_MS = 10 * 60_000;
// A sleeping or unreachable drive must not hold the page: past this it gets the last number, and the late one on its next ask.
const DRIVE_WAIT_MS = 500;
// Why Clean up left a folder, in the words Settings shows; anything else is "unsure".
const REASONS = { ignored: "dirty", "in progress": "dirty", busy: "inUse", recent: "inUse", written: "inUse", dirty: "dirty", unpushed: "unpushed", pinned: "pinned", locked: "pinned", "keep name": "pinned", "primary checkout": "pinned" };
const REASON_ORDER = ["inUse", "dirty", "unpushed", "pinned", "unsure"];
const hasOwnerRecord = (row) => row.botId && !row.synthetic && !row.id.startsWith("worktree:") && row.repo;
// Past this many waiting changes of its own a busy folder is walked again instead of remembered change by change.
const FLOOD = 1_000;
// Each change costs Windows a lookup per folder level, so past this many while the link index rests a folder is walked again instead.
const QUIET = 10;
// Only Windows watches recursively without a startup walk or delivery lag.
const WATCH = process.platform === "win32";
// `walk` caps the ignored-file walk per worktree; past it the worktree is kept, never deleted on a partial look.
// Small slices need the watched link index; elsewhere every slice walks the roots again.
export const SWEEP_BUDGET = { dirs: 500_000, ms: WATCH ? 60_000 : 10 * 60_000, walk: 100_000 };
const normalize = (file) => {
  const resolved = path.resolve(file);
  if (process.platform !== "win32") return resolved;
  let current = path.parse(resolved).root;
  const parts = resolved.slice(current.length).split(path.sep);
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return path.join(current, ...parts.slice(index + 1)).toLowerCase();
      current = fs.realpathSync.native(current);
    } catch {
      return path.join(current, ...parts.slice(index + 1)).toLowerCase();
    }
  }
  return current.toLowerCase();
};
const shut = (index) => { for (const watcher of [...index.watchers, ...index.sections.values()]) watcher.close(); };
const contains = (root, file) => file === root || file.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
const canonical = (file) => process.platform === "win32" ? file.toLowerCase() : file;
async function normalizeAsync(file, parents = null) {
  const resolved = path.resolve(file);
  if (process.platform !== "win32") return resolved;
  let current = path.parse(resolved).root;
  const parts = resolved.slice(current.length).split(path.sep);
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    const cached = parents?.get(current);
    if (cached) { current = cached; continue; }
    try {
      if ((await fsp.lstat(current)).isSymbolicLink()) return path.join(current, ...parts.slice(index + 1)).toLowerCase();
      const real = await fsp.realpath(current);
      parents?.set(current, real);
      current = real;
    } catch {
      return path.join(current, ...parts.slice(index + 1)).toLowerCase();
    }
  }
  return current.toLowerCase();
}
const scope = () => {
  const names = new Map();
  const parents = new Map();
  const norm = (file) => {
    const key = path.resolve(file);
    if (!names.has(key)) names.set(key, normalizeAsync(key, parents));
    return names.get(key);
  };
  const context = { norm, cache: new Map(), resolved: new Map(), pins: null, removed: 0, press: false, only: null, freed: new Map(), shared: new Map(), projects: new Map(), ahead: null, git: null, stats: { calls: 0, dirs: 0, links: 0, builds: 0, ms: 0 }, built: { dirs: 0, ms: 0 }, index: null, close: () => {
    if (context.index) shut(context.index);
    context.index = null;
  } };
  return context;
};
const nick = (label) => {
  const first = label?.split("|")[0].trim();
  return NICK_RE.test(first ?? "") ? first : null;
};

async function runGit(cwd, args, setPriority) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" };
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE"]) delete env[key];
    const child = execFile("git", ["-C", cwd, ...args], { env, windowsHide: true, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return reject(error);
      if (stdout.includes("\ufffd") || stderr?.trim() && args[1] !== "remove") return reject(new Error("uncertain cleanup inspection"));
      resolve(args.includes("-z") ? stdout : stdout.replace(/\r?\n$/, ""));
    });
    child.once("spawn", () => {
      try { setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch {}
    });
  });
}

async function directory(root) {
  const stat = await fsp.lstat(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
  const real = canonical(await fsp.realpath(root));
  return real === await normalizeAsync(root) ? real : null;
}

function resolveTempRoot(root) {
  if (!path.isAbsolute(root)) return root;
  try {
    const real = fs.realpathSync.native(root);
    return normalize(root) === normalize(real) ? root : real;
  } catch { return root; }
}

async function identity(file) {
  const { dev, ino } = await fsp.lstat(file, { bigint: true });
  return `${dev}:${ino}`;
}

async function absent(file) {
  try { await fsp.lstat(file); } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
  return false;
}

// AF_UNIX sockets are reparse points lstat denies; readlink's EINVAL proves they are not links.
async function statEntry(file) {
  try { return await fsp.lstat(file); } catch (error) {
    if (error.code !== "EACCES") throw error;
    try { await fsp.readlink(file); } catch (link) {
      // EINVAL also fits a directory whose children could be links.
      if (link.code === "EINVAL") {
        const entries = await fsp.readdir(path.dirname(file), { withFileTypes: true }).catch(() => []);
        const entry = entries.find((item) => item.name === path.basename(file));
        if (entry && !entry.isDirectory()) return null;
      }
    }
    throw error;
  }
}

// Status can't see ignored files, so a long run writing under one only shows in mtimes.
async function writtenSince(file, since, stats, walk, unlinkedParents = null) {
  const stat = await statEntry(file);
  if (!stat) return !!walk.check;
  if (walk.check) await walk.check(file, stat);
  if (stat.mtimeMs > since && !(stat.isDirectory() && unlinkedParents?.get(file) === stat.mtimeMs)) return true;
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  stats.dirs++;
  if (--walk.left < 0) return true;
  for (const name of await fsp.readdir(file)) if (await writtenSince(path.join(file, name), since, stats, walk, unlinkedParents)) return true;
  return false;
}

function through(names, file) {
  for (let end = file.length; end > 0; end = file.lastIndexOf(path.sep, end - 1)) if (names.has(file.slice(0, end))) return true;
  return false;
}

const into = (target, name, link) => !contains(target, name) && (contains(target, link.destination) ||
  (link.real && contains(target, link.real)) || link.hops?.some((hop) => contains(target, hop)));

async function resolvePin(file) {
  try { return await fsp.realpath(file); } catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
  }
  try {
    if ((await fsp.lstat(file)).isSymbolicLink()) throw new Error("unresolved cleanup pin");
  } catch (error) { if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error; }
  const parent = path.dirname(file);
  return parent === file ? file : path.join(await resolvePin(parent), path.basename(file));
}

async function walk(root, visit, depth = Infinity, normalized = null) {
  normalized ??= await normalizeAsync(root);
  for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    const stat = await statEntry(file);
    if (!stat) continue;
    const name = canonical(path.join(normalized, entry.name));
    if (await visit(file, stat, depth, name) !== false && stat.isDirectory() && !stat.isSymbolicLink() && depth > 1) await walk(file, visit, depth - 1, name);
  }
  await new Promise((resolve) => setImmediate(resolve));
}

async function unlinkLinks(root, tracked = new Set(), current = () => true, unlinkedParents = null, unlinked = null, beforeUnlink = null) {
  let checkedAt = -Infinity;
  let active = true;
  const check = async (fresh) => {
    if (active && (fresh || Date.now() - checkedAt >= 250)) {
      active = await current();
      checkedAt = Date.now();
    }
    return active;
  };
  const owned = (file, stat) => stat.isSymbolicLink() && !tracked.has(file);
  await walk(root, async (file, stat, _depth, normalized) => {
    const link = owned(normalized, stat);
    if (await check(link) && link) {
      let saved = null;
      if (unlinked) {
        const dest = await fsp.readlink(file);
        let dir = path.isAbsolute(dest);
        if (process.platform === "win32") {
          try { dir = (await fsp.stat(file)).isDirectory(); } catch {}
        }
        saved = { file, relative: path.relative(root, file), dest, dir };
      }
      if (beforeUnlink && !await beforeUnlink(saved)) { active = false; return; }
      await fsp.unlink(file);
      if (saved && !beforeUnlink) unlinked.push(saved);
      if (unlinkedParents) {
        const parent = path.dirname(file);
        unlinkedParents.set(parent, (await fsp.lstat(parent)).mtimeMs);
      }
    }
  });
  await walk(root, async (file, stat, _depth, normalized) => {
    const link = owned(normalized, stat);
    if (await check(link) && link) throw new Error("link appeared during cleanup");
  });
  return active;
}

async function restoreLinks(target, unlinked, expectedId = null) {
  if (!unlinked.length) return;
  const real = await directory(target);
  if (!real) return;
  if (expectedId !== null && await identity(target) !== expectedId) return;
  for (const { relative, dest, dir } of unlinked) {
    const file = path.join(target, relative);
    if (!await absent(file)) continue;
    const parent = path.dirname(file);
    const relParent = path.dirname(relative);
    await fsp.mkdir(parent, { recursive: true });
    const expectedParent = relParent === "." ? real : canonical(path.join(real, relParent));
    const made = await fsp.lstat(parent);
    if (!made.isDirectory() || made.isSymbolicLink() || canonical(await fsp.realpath(parent)) !== expectedParent) continue;
    const type = process.platform === "win32" ? (dir ? (path.isAbsolute(dest) ? "junction" : "dir") : "file") : undefined;
    try { await fsp.symlink(dest, file, type); } catch (error) { if (error.code !== "EEXIST") throw error; }
  }
}

// Windows refuses a folder rename while any process has a working folder or open file inside.
// The probe is journaled before the first rename so a stop or failed rename back still restores it at any depth.
async function probeMovable(target, journal) {
  const probe = path.join(path.dirname(target), `.pane-cleanup-probe-${crypto.randomBytes(6).toString("hex")}-${path.basename(target)}`);
  if (!await journal.add(probe, target)) return {};
  try {
    await fsp.rename(target, probe);
  } catch (error) {
    if (await absent(probe).catch(() => false)) await journal.drop(probe);
    if (["EBUSY", "EPERM", "EACCES"].includes(error.code)) return {};
    throw error;
  }
  try { await fsp.rename(probe, target); } catch (error) { return { probe, code: error.code }; }
  await journal.drop(probe);
  return null;
}

// Every stat of the tree at once, settled so none rejects unheard; one at a time, hundreds of kept folders took minutes.
async function statTree(dir) {
  const names = await fsp.readdir(dir, { withFileTypes: true });
  return Promise.allSettled(names.map(async ({ name }) => {
    const file = path.join(dir, name);
    const entry = await statEntry(file);
    if (!entry) return null;
    if (entry.isDirectory() && !entry.isSymbolicLink()) return { children: await statTree(file) };
    const stamp = [file, entry.mtimeMs, entry.size].join("\0");
    if (!entry.isFile()) return { stamp };
    if (entry.nlink <= 1) return { stamp, size: entry.size };
    // Windows inode numbers pass 2^53, so only bigint ones tell two files apart.
    const { dev, ino } = await fsp.lstat(file, { bigint: true });
    return { stamp, size: entry.size, nlink: entry.nlink, key: `${dev}:${ino}` };
  }));
}

// Bytes a delete frees: a file another hard link outside the folder still holds stays on disk. Null when the folder is gone.
async function freeable(root, seen = new Map(), stamps = []) {
  let bytes = 0;
  // Added in walk order, so a walk an error cuts short counts what it reached before the error.
  const add = (items) => {
    for (const item of items) {
      if (item.status === "rejected") throw item.reason;
      const { children, stamp, size, nlink, key } = item.value ?? {};
      if (stamp) stamps.push(stamp);
      if (children) add(children);
      else if (!key) bytes += size ?? 0;
      else {
        const count = (seen.get(key) ?? 0) + 1;
        seen.set(key, count);
        if (count === nlink) bytes += size;
      }
    }
  };
  try {
    const stat = await fsp.lstat(root);
    if (!stat.isDirectory()) return null;
    add(await statTree(root));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (!bytes) return null;
  }
  return bytes;
}

async function linkTree(root, copy, skip = () => false) {
  await fsp.mkdir(copy, { recursive: true });
  if (!await directory(copy)) throw new Error("linked cleanup backup destination");
  const real = canonical(await fsp.realpath(copy));
  await walk(root, async (file, stat) => {
    if (stat.isSymbolicLink()) throw new Error("unsupported cleanup backup entry");
    const relative = path.relative(root, file);
    if (stat.isDirectory() && skip(relative)) return false;
    const destination = path.join(copy, relative);
    if (stat.isDirectory()) {
      await fsp.mkdir(destination, { recursive: true });
      const made = await fsp.lstat(destination);
      if (!made.isDirectory() || made.isSymbolicLink() || canonical(await fsp.realpath(destination)) !== canonical(path.join(real, relative))) throw new Error("linked cleanup backup destination");
    } else {
      if (!stat.isFile()) throw new Error("unsupported cleanup backup entry");
      if (!await absent(destination)) return;
      // An already shared file may be at the filesystem's hardlink limit, and the repository may be on another drive.
      if (stat.nlink <= 1 && !relative.split(path.sep).some((name) => canonical(name) === MODULES)) {
        try { await fsp.link(file, destination); return; } catch (error) { if (!["EMLINK", "UNKNOWN", "EXDEV"].includes(error.code)) throw error; }
      }
      // A copy cut short must not pass for the file at the next try.
      const part = `${destination}.pane-cleanup-part`;
      await fsp.copyFile(file, part);
      await fsp.rename(part, destination);
    }
  });
}

async function restoreBackup(op, complete, remade) {
  const { target, gitdir, backup, backupId, links } = op;
  if (await identity(op.repo) !== op.commonId || !await directory(op.repo) || await identity(op.root) !== op.rootId || !await directory(op.root)) throw new Error("cleanup repository changed");
  const places = [[gitdir, "adminId"], [target, "id"]];
  for (const [file, key] of places) {
    // A restore cut off before it noted the folder it made leaves that folder empty.
    if (!await absent(file) && (!await directory(file) || await identity(file) !== op[key] && !(complete && !(await fsp.readdir(file)).length))) throw new Error("cleanup destination changed");
    if (!(complete && await absent(path.dirname(file))) && !await directory(path.dirname(file))) throw new Error("linked cleanup parent");
    if (!complete && await absent(file)) throw new Error("missing cleanup destination");
  }
  if (backup && (!await directory(backup) || await identity(backup) !== backupId)) throw new Error("cleanup backup changed");
  if (complete) {
    const metadata = path.join(backup, "git");
    if (!await directory(metadata) || !await directory(path.join(backup, "tree"))) throw new Error("cleanup backup changed");
    // Git drops the folder of all registrations with the last one.
    for (const [file, key] of places) {
      await fsp.mkdir(file, { recursive: true });
      const made = await identity(file);
      if (made !== op[key]) remade({ [key]: made });
    }
    await linkTree(metadata, gitdir);
    await linkTree(path.join(backup, "tree"), target, (relative) => op.moves.includes(relative));
  }
  for (const relative of op.moves) {
    const from = path.join(backup, "tree", relative);
    if (await absent(from)) continue;
    const to = path.join(target, relative);
    if (!await directory(from) || !await directory(path.dirname(to)) || !await absent(to)) throw new Error("cleanup dependency changed");
    await fsp.rename(from, to);
  }
  await restoreLinks(target, links);
  for (const { relative, dest } of links) {
    if (await fsp.readlink(path.join(target, relative)) !== dest) throw new Error("cleanup link changed");
  }
}

// The backup shares each file with the folder, so a save in place shows here even after the folder went.
async function stamps(tree, moves) {
  const list = [];
  await walk(tree, (file, stat) => {
    const relative = path.relative(tree, file);
    if (stat.isFile()) list.push([relative, stat.mtimeMs, stat.size].join("\0"));
    return !moves.includes(relative);
  });
  return crypto.createHash("sha256").update(list.sort().join("\n")).digest("hex");
}

const savedSince = async (op) => op.phase === "removing" && op.saved && await stamps(path.join(op.backup, "tree"), op.moves) !== op.saved;

async function removeWithBackup(op, skip, final, checkpoint, remove, changed) {
  const { target, gitdir } = op;
  const backup = await fsp.mkdtemp(path.join(path.dirname(target), ".pane-cleanup-"));
  const tree = path.join(backup, "tree");
  op.backup = backup;
  op.backupId = await identity(backup);
  checkpoint("copy");
  const skipped = [];
  await linkTree(target, tree, (relative) => {
    if (!skip(relative)) return false;
    skipped.push(relative);
    return true;
  });
  await fsp.cp(gitdir, path.join(backup, "git"), { recursive: true, verbatimSymlinks: true });
  const held = await final();
  if (held) return held;
  for (const relative of skipped) {
    const from = path.join(target, relative);
    const to = path.join(tree, relative);
    if (!await directory(from)) throw new Error("unsupported cleanup backup entry");
    await fsp.mkdir(path.dirname(to), { recursive: true });
    op.moves.push(relative);
    checkpoint("moving");
    try { await fsp.rename(from, to); } catch (error) {
      if (process.platform === "win32" && ["EBUSY", "EPERM", "EACCES"].includes(error.code)) return { reason: "busy" };
      throw error;
    }
    const parent = path.dirname(from);
    changed.set(parent, (await fsp.lstat(parent)).mtimeMs);
  }
  op.saved = await stamps(tree, op.moves);
  const late = await final(true);
  if (late) return late;
  checkpoint("removing");
  await remove();
  if (await savedSince(op)) throw new Error("file saved during cleanup");
  checkpoint("verified");
  return null;
}

export async function readCleanupPins(dataDir) {
  const pins = [];
  for (const name of ["bots.json", "groups.json"]) {
    const file = path.join(dataDir, name);
    let text;
    try { text = await fsp.readFile(file, "utf8"); } catch (error) {
      if (error.code !== "ENOENT") throw error;
      try { await fsp.lstat(file); } catch (missing) {
        if (missing.code === "ENOENT") continue;
        throw missing;
      }
      throw error;
    }
    const records = JSON.parse(text);
    if (!Array.isArray(records)) throw new Error("invalid cleanup pins");
    for (const record of records) {
      for (const item of [record, ...(record.tasks ?? [])]) {
        // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Malformed persisted pins must prevent deletion.
        if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("invalid cleanup pin");
        for (const cwd of [item.cwd, item.pinnedCwd]) {
          if (cwd == null || cwd === "") continue;
          // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Pin paths cross the persisted JSON boundary.
          if (typeof cwd !== "string" || !path.isAbsolute(cwd)) throw new Error("invalid cleanup pin");
          pins.push(cwd);
        }
      }
    }
  }
  return pins;
}

export function createPaneCleanup({ home, tempRoot = os.tmpdir(), worktreeRoot = path.join(home, "orbit-wt"), pinned = [], now = Date.now, retryMs = 60_000, schedule = setTimeout, cancel = clearTimeout, setPriority = os.setPriority, instance = process.defaultApp ? process.env.OMB_USER_DATA || "dev" : "app", budget = SWEEP_BUDGET, peakFile = null, cpu = () => 0, warn = () => {} }) {
  tempRoot = resolveTempRoot(tempRoot);
  const worktreeRoots = [...new Set([worktreeRoot, path.join(home, "orbit-wt")].map((root) => path.resolve(root)))];
  const rootFor = async (file, norm) => {
    let root = null;
    for (const folder of worktreeRoots) {
      const name = await norm(folder);
      if (name === file) return null;
      if (contains(name, file) && (!root || name.length > root.name.length)) root = { folder, name };
    }
    return root;
  };
  const git = (cwd, args) => runGit(cwd, args, setPriority);
  const file = path.join(home, ".orbit", "pane-ledger.json");
  const log = path.join(home, ".orbit", "cleanup.log");
  const stamp = path.join(home, ".orbit", "cleanup-sweep.json");
  const probesFile = path.join(home, ".orbit", "cleanup-probes.json");
  let entries;
  try {
    entries = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(entries)) entries = [];
  } catch { entries = []; }
  const valid = (entry) => entry && typeof entry.id === "string" && typeof entry.cwd === "string" && typeof entry.tempRoot === "string";
  entries = entries.filter(valid);
  // Rows from before instance ids stay closable by any instance.
  for (const entry of entries) if (!entry.closedAt && (entry.instance ?? instance) === instance) entry.closedAt = now();
  const peak = peakFile ? createWorkerPeak(peakFile, entries.filter((entry) => (entry.instance ?? instance) === instance), now, warn) : null;
  let panes = () => [];
  let tail = Promise.resolve();
  let timer = null;
  let started = false;
  let stopped = false;
  let cursor = null;
  let looseCursor = null;
  let closing = null;
  const retries = new Set();
  const { mark, ours, takeMarked } = scratchMarks(instance, warn);
  const live = new Set();
  let linkIndex = null;
  let failed = null;
  const why = new Map();
  // What the last measure named, the only folders a press may take, and why the rest stayed.
  let named = null;
  let report = { at: null, total: 0, bots: [], drive: null, cleaned: null, failed: false };
  let measuring = null;
  let cleaning = null;
  // Set while a measure runs the press's checks: nothing is deleted, moved or written to the ledger and log.
  let dry = false;
  // A measure notes what it finds on copies of the rows, so the ledger never hears of it.
  let copies = null;
  const rows = () => copies ?? entries;
  // A walk that ended in doubt is not repeated in its pass, nor in a later one while its folder still can't be watched.
  const fail = ({ key, roots, dir, doubt }) => { failed = { key, roots, dir, cause: doubt }; };
  const retry = () => {
    if (failed?.dir) {
      try { fs.watch(failed.dir).close(); } catch (error) { if (error.code !== "ENOENT") return; }
    }
    failed = null;
  };
  const fresh = async (run) => {
    const context = scope();
    // Its watchers keep the link index current between runs; every other lookup is made again.
    context.index = linkIndex;
    context.recheck = linkIndex;
    linkIndex = null;
    if (context.index?.doubt) {
      fail(context.index);
      context.close();
    }
    live.add(context);
    try { return await run(context); } finally {
      live.delete(context);
      for (const project of context.projects.values()) project.close();
      if (context.index?.doubt) fail(context.index);
      if (stopped || !context.index || context.index.stale || context.index.doubt) context.close();
      else {
        linkIndex = context.index;
        linkIndex.rest = cpu();
      }
    }
  };
  const saveState = (target, state) => {
    const temporary = `${target}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(temporary, target);
      return true;
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch {}
      warn(error);
      return false;
    }
  };
  const rowKey = (row) => `${row.id}:${row.openedAt}`;
  const met = new Set(entries.map(rowKey));
  // Another running Wink writes its panes to the same file.
  const meet = () => {
    let saved;
    try { saved = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return; }
    if (!Array.isArray(saved)) return;
    for (const row of saved.filter(valid)) {
      if ((row.instance ?? instance) === instance || row.synthetic || row.orphan) continue;
      const known = entries.find((entry) => rowKey(entry) === rowKey(row));
      if (known && !known.closedAt) Object.assign(known, row);
      else if (!met.has(rowKey(row))) entries.push(row);
      met.add(rowKey(row));
    }
  };
  const save = () => { meet(); return saveState(file, entries); };
  const enqueue = (run) => {
    const result = tail.then(run).catch(warn);
    tail = result;
    return result;
  };
  const record = async (kind, target, fields) => {
    await fsp.appendFile(log, JSON.stringify({ at: new Date(now()).toISOString(), kind, path: target, ...fields }) + "\n", { mode: 0o600 });
  };
  const kept = async (entry, target, reason, detail = {}, kind = "kept") => {
    why.set(target, reason);
    if (dry) return;
    if (kind === "kept") entry.kept = reason;
    const said = JSON.stringify([kind, reason, detail]);
    if (entry.said === said) return;
    entry.said = said;
    await record(kind, target, { ...detail, reason });
  };
  const scratchFor = async (entry, norm) => {
    const name = entry.orphan ? path.basename(entry.scratch).slice(5) : nick(entry.label);
    if (!name || !path.isAbsolute(entry.tempRoot)) return null;
    const target = path.resolve(entry.tempRoot, `wink-${name}`);
    return await norm(path.dirname(target)) === await norm(entry.tempRoot) && target === entry.scratch ? target : null;
  };
  // The host also names closed panes that a line opens again; only their folder is held for them.
  const livePanes = async () => (await panes()).filter((pane) => !pane.closed);
  const scratchBusy = async (entry, target) => {
    const label = nick(entry.label);
    // One memo per recheck: sharing it across rechecks would hide a re-pointed junction.
    const parents = new Map();
    for (const pane of await livePanes()) if ((label && nick(pane.label) === label) || contains(target, await normalizeAsync(pane.cwd, parents)) || contains(target, await normalizeAsync(await resolvePin(pane.cwd), parents))) return true;
    return false;
  };
  const finishScratch = async (target, owner, norm) => {
    const normalized = await norm(target);
    for (const entry of rows().slice(0, rows().indexOf(owner) + 1)) if (!entry.scratchDone && entry.scratch && await norm(entry.scratch) === normalized) entry.scratchDone = true;
    if (!dry) save();
  };
  // A measure deletes nothing, so a file two named folders share is freed with the last of them.
  const size = async (context, target) => await freeable(target, dry ? context.shared : undefined) ?? 0;
  /** Counts a folder; false on a press when its commit or a file is not the one that was measured. */
  const free = async (context, name, target, botId, commit = "") => {
    const stamps = [];
    const bytes = await freeable(target, dry ? context.shared : undefined, stamps) ?? 0;
    const files = crypto.createHash("sha256").update([commit, ...stamps.sort()].join("\n")).digest("hex");
    if (!dry && files !== context.only.went.get(name).files) return false;
    context.freed.set(name, { botId: botId ?? null, bytes, files });
    return true;
  };
  // A press takes the folders the shown number was made of; another folder at the same path is not one.
  const wanted = async (context, name, target) => !context.only || context.only.went.get(name)?.id === await identity(target);
  const removeScratch = async (entry, retry, context) => {
    if (entry.scratchDone) return;
    const target = await scratchFor(entry, context.norm);
    if (!target) { entry.scratchDone = true; return; }
    const normalized = await context.norm(target);
    const name = path.basename(normalized);
    const current = async (missing = false) => {
      if (!missing && !await matchesScratch(target, entry.scratchId)) return false;
      if (await scratchBusy(entry, normalized)) return false;
      const count = rows().length;
      const parents = new Map();
      for (const other of rows().toReversed()) {
        if (!other.scratch) continue;
        const file = path.resolve(other.scratch);
        const leaf = canonical(path.basename(file));
        // Only a short alias can change a valid scratch basename.
        const alias = process.platform === "win32" && (leaf.length <= 12 || !/^wink-[a-z0-9-]+$/.test(leaf));
        if (leaf !== name && !alias) continue;
        if (await normalizeAsync(file, parents) === normalized) return other === entry && !await scratchBusy(entry, normalized) && rows().length === count;
      }
      return false;
    };
    try {
      if (await absent(target)) {
        if (await current(true)) await finishScratch(target, entry, context.norm);
        return;
      }
      if (!await wanted(context, normalized, target)) return;
      if (!await current() || !await directory(target)) return;
      if (!await ours(target)) { entry.scratchDone = true; return; }
      if (entry.orphan && await writtenSince(target, now() - DAY_MS, context.stats, { left: Infinity })) { entry.closedAt = now(); return; }
      const tracked = new Set();
      const guard = async () => {
        if (await protections(normalized, context).isPinned()) return "pinned";
        if (await scratchStore(target, { directory, absent })) return "store";
        return scratchRepoReason(target, { git, tracked, others: [...new Set(rows().map((other) => other.repo).filter(Boolean))], norm: context.norm });
      };
      const linked = await linkedInto(target, context);
      if (linked) return kept(entry, target, linked.reason, linked);
      const heldReason = await guard(); if (heldReason) return kept(entry, target, heldReason);
      if (context.press) {
        if (await heldOpen(target)) return kept(entry, target, "busy");
        if (!await free(context, normalized, target, entry.botId)) return kept(entry, target, "written");
        if (dry) return;
      }
      if (!await unlinkLinks(target, tracked, current)) return;
      if (!await directory(target) || !await current()) return;
      const late = await linkedInto(target, context, true);
      if (late) return kept(entry, target, late.reason, late);
      const heldLate = await guard(); if (heldLate) return kept(entry, target, heldLate);
      if (!await current() || !await ours(target)) return;
      await fsp.rm(target, { recursive: true });
      await finishScratch(target, entry, context.norm);
      context.removed++;
      await record("scratch", target);
    } catch (error) {
      if (error.code === "ENOENT") return;
      if (retry && !dry && ["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(error.code)) {
        const handle = schedule(() => {
          retries.delete(handle);
          if (!stopped) void enqueue(() => fresh((context) => removeScratch(entry, false, context)));
        }, retryMs);
        handle.unref?.();
        retries.add(handle);
      } else warn(error);
    }
  };
  const hold = (counts, name, delta, self = false) => {
    for (let end = self ? name.length : name.lastIndexOf(path.sep); end > 0; end = name.lastIndexOf(path.sep, end - 1)) {
      const dir = name.slice(0, end);
      const count = (counts.get(dir) ?? 0) + delta;
      if (count) counts.set(dir, count);
      else counts.delete(dir);
    }
  };
  const forget = (index, name) => {
    const link = index.links.get(name);
    if (!link) return;
    index.links.delete(name);
    hold(index.holders, name, -1);
    hold(index.targets, link.destination, -1, true);
  };
  // Most changes are files; only a folder holding links needs the scan.
  const drop = (index, name) => {
    forget(index, name);
    for (const key of index.unreadable.keys()) if (contains(name, key)) index.unreadable.delete(key);
    if (index.holders.has(name)) for (const key of index.links.keys()) if (contains(name, key)) forget(index, key);
  };
  const inspect = async (context, file, name, top = null, deep = true, section = null) => {
    const { index, cache, stats } = context;
    if (section?.primary && path.basename(name) === ".git") return;
    if (index.skip && contains(index.skip.name, name)) { index.skip.seen = true; return; }
    if (index.unreadable.delete(name)) deep = true;
    const unreadable = async (error) => {
      if (!error.code) throw error;
      if (error.code === "ENOENT" && await absent(file).catch(() => false)) return drop(index, name);
      index.unreadable.set(name, { file, top, section });
    };
    let stat;
    let gone = false;
    try { stat = await statEntry(file); } catch (error) {
      if (error.code !== "ENOENT") return unreadable(error);
      gone = true;
    }
    if (section && !(stat?.isDirectory() && !stat.isSymbolicLink())) {
      index.sections.get(name)?.close();
      index.sections.delete(name);
      index.nonLoose.delete(name);
    }
    if (gone) return drop(index, name);
    if (!stat?.isSymbolicLink()) forget(index, name);
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      stats.links++;
      let destination;
      try { destination = path.resolve(path.dirname(file), await fsp.readlink(file)); } catch (error) {
        return unreadable(error);
      }
      destination = await normalizeAsync(destination, index.parents);
      const chain = await resolveLink(file, destination, canonical, (hop) => normalizeAsync(hop, index.parents));
      if (chain.unreadable) index.unreadable.set(name, { file, top, section });
      const link = { file, destination, real: chain.real, hops: chain.hops };
      const before = index.links.get(name);
      if (!before || before.destination !== link.destination || before.real !== link.real) {
        index.relinked.set(name, !!before);
        index.touched = true;
      }
      if (before) hold(index.targets, before.destination, -1, true);
      else hold(index.holders, name, 1);
      hold(index.targets, link.destination, 1, true);
      index.links.set(name, link);
      return;
    }
    if (!deep || !stat.isDirectory()) return;
    const packages = path.basename(name) === MODULES;
    if (section && WATCH && (!packages || section.primary)) {
      index.sections.get(name)?.close();
      try {
        index.ids.set(name, await sectionId(file));
        index.sections.set(name, watch(index, section, file));
      } catch (error) {
        index.sections.delete(name);
        if (["EACCES", "EPERM", "ENOENT"].includes(error.code)) return unreadable(error);
        index.dir ??= file;
        index.doubt ||= "watch";
      }
    }
    if (packages) {
      return scanPackages(index, file, name, stat, (link, key) => inspect(context, link, canonical(key), null, false), drop);
    }
    stats.dirs++;
    let saved = cache.get(name);
    if (!saved || ["dev", "ino", "mtimeMs", "ctimeMs"].some((key) => saved[key] !== stat[key])) {
      let names;
      try { names = await fsp.readdir(file, { withFileTypes: true }); } catch (error) {
        return unreadable(error);
      }
      names = names.filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && !BACKUP_RE.test(entry.name)).map((entry) => entry.name);
      if (saved && index.stale) forgetMissing(index, name, saved.names, names, drop);
      saved = { dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, names };
      cache.set(name, saved);
      index.touched = true;
    }
    for (const child of saved.names) if (!top?.temp || child.startsWith("wink-")) await inspect(context, path.join(file, child), canonical(path.join(name, child)), null, true, top);
  };
  const linkRoots = async () => {
    const roots = [];
    for (const [index, root] of worktreeRoots.entries()) {
      try {
        const name = await directory(root);
        if (!name) {
          if (index > 0) continue;
          return root;
        }
        if (roots.some((other) => contains(other.name, name))) continue;
        for (const other of roots.slice()) if (contains(name, other.name)) roots.splice(roots.indexOf(other), 1);
        roots.push({ file: root, temp: false, name });
      } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    for (const root of new Set([tempRoot, ...entries.map((entry) => entry.tempRoot)])) {
      try {
        if (!await directory(root)) throw new Error("linked TEMP root");
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      roots.push({ file: root, temp: true });
    }
    return roots;
  };
  const watch = (index, root, dir = root.file) => {
    const base = path.relative(root.file, dir);
    const section = base ? canonical(path.join(root.normalized, base)) : null;
    const dirty = (rel) => {
      if (root.temp) return;
      index.epoch++;
      if (!index.nonLoose.size) return;
      if (section) { index.nonLoose.delete(section); return; }
      if (rel == null || rel.includes("~")) { index.nonLoose.clear(); return; }
      const top = rel.split(path.sep)[0];
      if (top) index.nonLoose.delete(canonical(path.join(root.normalized, top)));
    };
    const closeSection = () => {
      watcher.close();
      if (section && index.sections.get(section) === watcher) index.sections.delete(section);
    };
    const note = (rel, deep) => {
      dirty(rel);
      const file = path.join(root.file, rel);
      if (!index.changes.has(file)) index.waiting.set(base, (index.waiting.get(base) ?? 0) + 1);
      index.changes.set(file, { root, rel, deep: deep || !!index.changes.get(file)?.deep });
    };
    const lost = () => {
      dirty(null);
      if (base) note(base, true);
      else index.relist.add(root);
    };
    let resting = 0;
    // A root is watched one level deep with a watcher per top folder, so deleting one floods no other.
    const watcher = fs.watch(dir, { recursive: !!base }, (type, rel) => {
      // Watching a resting index past what building it cost is dearer than building it again.
      if (index === linkIndex && cpu() - index.rest > index.cost) { linkIndex = null; shut(index); }
      else if (!["rename", "change"].includes(type)) { dirty(null); index.doubt ||= "event"; }
      else if (base && index === linkIndex && ++resting > QUIET) { closeSection(); lost(); }
      else if (rel == null) lost();
      // A deleted folder's watcher names its own path without end.
      else if (path.isAbsolute(rel)) { closeSection(); lost(); }
      else {
        const parts = path.join(base, rel).split(path.sep);
        if (parts.some((part) => BACKUP_RE.test(part))) return;
        if (base && index.waiting.get(base) >= FLOOD && !index.changes.has(path.join(dir, rel))) lost();
        else if (!root.temp || parts[0].startsWith("wink-") || parts[0].includes("~")) note(path.join(base, rel), type === "rename");
      }
    });
    watcher.on("error", () => {
      if (section) closeSection();
      else {
        index.dir ??= dir;
        index.doubt ||= "lost";
      }
      lost();
    });
    return watcher;
  };
  const rootId = async (file) => {
    const { dev, ino } = await fsp.stat(file, { bigint: true });
    return `${dev}:${ino}`;
  };
  // A rename changes ctime, so a folder moved aside and back while events were lost is walked again.
  const sectionId = async (file) => {
    const { dev, ino, ctimeNs } = await fsp.lstat(file, { bigint: true });
    return `${dev}:${ino}:${ctimeNs}`;
  };
  // Events lost at a root only hide its direct children; each section's own watcher still covers what is below.
  const relist = async (index, root) => {
    const names = new Map((await fsp.readdir(root.file)).map((name) => [canonical(path.join(root.normalized, name)), name]));
    for (const name of [...index.sections.keys(), ...index.links.keys(), ...index.unreadable.keys()]) {
      if (path.dirname(name) === root.normalized && !names.has(name)) names.set(name, path.basename(name));
    }
    for (const [name, rel] of names) {
      if (BACKUP_RE.test(rel) || (root.temp && !rel.startsWith("wink-"))) continue;
      const same = index.sections.has(name) && await sectionId(path.join(root.file, rel)).catch(() => null) === index.ids.get(name);
      if (!same) index.changes.set(path.join(root.file, rel), { root, rel, deep: true });
    }
  };
  const moved = async (index) => {
    for (const root of index.roots) {
      try { if (await rootId(root.file) !== root.id) return true; } catch (error) {
        if (error.code !== "ENOENT") throw error;
        return true;
      }
    }
    return false;
  };
  const watched = (index, file) => index.roots.some((root) => contains(root.normalized, file) && (!root.temp || path.relative(root.normalized, file).startsWith("wink-")));
  const build = async (context, roots, key, skip) => {
    const index = { key, roots: [], modules: new Map(), links: new Map(), unreadable: new Map(), holders: new Map(), targets: new Map(), changes: new Map(), waiting: new Map(), parents: new Map(), stale: !WATCH, doubt: false, touched: false, relinked: new Map(), watchers: [], sections: new Map(), ids: new Map(), relist: new Set(), dir: null, skip, nonLoose: new Map(), epoch: 0 };
    context.index = index;
    context.stats.builds++;
    const spent = cpu();
    const { dirs } = context.stats;
    const begun = performance.now();
    for (const root of roots) index.roots.push({ ...root, normalized: await normalizeAsync(root.file, index.parents), id: await rootId(root.file) });
    if (WATCH) {
      for (const root of index.roots) {
        try { index.watchers.push(watch(index, root)); } catch {
          index.dir ??= root.file;
          index.doubt ||= "watch";
        }
      }
    }
    for (const root of index.roots) await inspect(context, root.file, root.normalized, root);
    // A watched index is walked once and kept, so that walk is outside the sweep's budget.
    if (!index.stale) {
      context.built.dirs += context.stats.dirs - dirs;
      context.built.ms += performance.now() - begun;
    }
    index.cost = cpu() - spent;
  };
  const refresh = async (context, normalized, links, settle = true) => {
    const { index } = context;
    if (index.stale) return links && refreshUnwatched(context, inspect);
    index.parents = new Map();
    // Changes that land while a pass inspects get another pass; a pass that moves no link or folder settles.
    for (let pass = 0; pass < 20; pass++) {
      if (settle) await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
      if (index.doubt) return;
      index.touched = false;
      index.relinked.clear();
      // Permissions can change without a watch event.
      if (context.recheck === index) {
        context.recheck = null;
        for (const [name, { file, top, section }] of [...index.unreadable]) await inspect(context, file, name, top, true, section);
      }
      if (index.skip && index.skip.name !== normalized) {
        const { file, name, seen } = index.skip;
        index.skip = null;
        if (seen) {
          drop(index, name);
          await inspect(context, file, name, null, true, index.roots.find((root) => path.dirname(name) === root.normalized));
        }
      }
      const unheard = [...index.relist];
      index.relist.clear();
      for (const root of unheard) await relist(index, root);
      if (!index.changes.size && !index.touched) return;
      const changes = [...index.changes.values()].sort((a, b) => a.rel.length - b.rel.length);
      index.changes.clear();
      index.waiting.clear();
      const walked = new Set();
      for (const { root, rel, deep } of changes) {
        const file = path.join(root.file, rel);
        // Windows may name a change by its 8.3 alias.
        const name = rel.includes("~") ? await normalizeAsync(file, index.parents) : canonical(path.join(root.normalized, rel));
        const relative = path.relative(root.normalized, name);
        if (!relative) { index.doubt ||= "root"; return; }
        if (!contains(root.normalized, name) || relative.split(path.sep).some((part) => BACKUP_RE.test(part)) || (root.temp && !relative.startsWith("wink-"))) continue;
        let parent = name;
        while (parent.length > root.normalized.length && !walked.has(parent)) parent = path.dirname(parent);
        if (walked.has(parent)) continue;
        if (deep) { drop(index, name); walked.add(name); }
        await inspect(context, file, name, null, deep, relative.includes(path.sep) ? null : root);
      }
      // A re-pointed link only redirects links that already resolve away from their destination; a new one can also land on a direct link's path.
      const added = new Set([...index.relinked].filter(([name, was]) => !was && index.targets.has(name)).map(([name]) => name));
      if (links && index.relinked.size) for (const [name, link] of index.links) if (link.real !== link.destination || (added.size && through(added, link.destination))) await inspect(context, link.file, name, null, false);
      if (!index.touched) return;
    }
    // A busy PC never goes quiet, so the last pass stands: a link it moved into the target is in the index.
  };
  const resolveLinks = async ({ index, stats }) => {
    // Only a link through another link or out of the watched folders can be re-pointed unseen.
    const groups = new Map();
    for (const link of index.links.values()) {
      stats.links++;
      if (link.real === link.destination && watched(index, link.destination)) continue;
      const group = groups.get(link.destination) ?? [];
      group.push(link);
      groups.set(link.destination, group);
    }
    let unreadable = false;
    const pending = [...groups.values()];
    // The main process shares the four file threads, so more lookups at once would hold up its own file work.
    for (let start = 0; start < pending.length; start += 2) await Promise.all(pending.slice(start, start + 2).map(async (group) => {
      const { destination } = group[0];
      const chain = await resolveLink(destination, destination, canonical, normalizeAsync);
      if (chain.unreadable) unreadable = true;
      for (const link of group) {
        link.real = chain.real;
        link.hops = chain.hops;
      }
    }));
    return unreadable;
  };
  const linkedInto = async (target, context, final = false, settle = true) => {
    const started = performance.now();
    try {
      const normalized = await normalizeAsync(target);
      const roots = context.primary ? [context.primary] : await linkRoots();
      if (!Array.isArray(roots)) return { reason: "linked", link: roots };
      const key = roots.map(({ file, temp }) => `${temp}:${file}`).join("\0");
      if (context.index?.key !== key) context.close();
      if (context.index?.doubt) return { reason: "doubt", cause: context.index.doubt };
      const unreadable = { reason: "doubt", cause: "unreadable" };
      // A link can resolve through a junction no watcher sees.
      if (final && context.index?.stale === false) {
        if (context.index.unreadable.size) {
          await refresh(context, normalized, true, settle);
          if (context.index.unreadable.size) return unreadable;
        }
        context.unresolved ||= await resolveLinks(context);
      }
      if (context.index) await refresh(context, normalized, true, settle);
      if (!context.index && failed?.key === key && !await moved(failed)) return { reason: "doubt", cause: failed.cause };
      if (!context.index) {
        if (!context.primary) failed = null;
        await build(context, roots, key, WATCH && { file: target, name: normalized, seen: false });
        await refresh(context, normalized, false, settle);
      }
      // A root renamed aside and recreated leaves its watcher on the old folder.
      if (WATCH && !context.index.doubt && await moved(context.index)) context.index.doubt = "moved";
      if (context.index.doubt) return { reason: "doubt", cause: context.index.doubt };
      if (context.index.relist.size) return { reason: "doubt", cause: "lost" };
      const blocked = context.unresolved || context.index.unreadable.size ? unreadable : null;
      // A watch handle on the candidate would hold up its own delete.
      const own = context.index.sections.get(normalized);
      if (own && !blocked) {
        own.close();
        context.index.sections.delete(normalized);
        context.index.nonLoose.delete(normalized);
        context.index.skip = { file: target, name: normalized, seen: true };
      }
      for (const [name, link] of context.index.links) {
        if (into(normalized, name, link) && !(dry && through(context.freed, name))) return { reason: "linked", link: link.file };
      }
      return blocked;
    } catch (error) {
      // A walk cut short leaves an index that misses links.
      if (context.index) context.index.doubt ||= "error";
      throw error;
    } finally {
      context.stats.calls++;
      context.stats.ms += performance.now() - started;
    }
  };
  const linkedFromPrimary = async (target, common, context, final) => {
    if (!context.projects.has(common)) {
      const project = Object.assign(scope(), { freed: context.freed });
      try { project.primary = await primaryRoot(git, common, directory, await context.norm(home)); } catch (error) { warn(error); }
      context.projects.set(common, project);
    }
    const project = context.projects.get(common);
    if (project.primary === undefined) return { reason: "doubt", cause: "unreadable" };
    return project.primary && linkedInto(target, project, final, false);
  };
  const protections = (base, context) => {
    const { norm } = context;
    const resolved = (file, fresh) => {
      if (fresh) return resolvePin(file).then(canonical);
      if (!context.resolved.has(file)) context.resolved.set(file, resolvePin(file).then(canonical));
      return context.resolved.get(file);
    };
    const matches = async (file, fresh, covers) => covers(await norm(file)) || covers(await resolved(file, fresh));
    // A pin above the folder keeps it only from inside the folder's cleanup root, never from a home folder or drive root holding it.
    const cleanupRoot = async () => {
      let root = null;
      for (const folder of [...worktreeRoots, tempRoot]) {
        const name = await norm(folder);
        if (contains(name, base) && (!root || name.length > root.length)) root = name;
      }
      return root;
    };
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Accept fixed pins or a loader that refreshes them.
    const loadPins = async () => typeof pinned === "function" ? await pinned() : pinned;
    return {
      async isPinned(fresh = true) {
        const pins = fresh ? await loadPins() : await (context.pins ??= loadPins());
        const root = await cleanupRoot();
        for (const pin of pins) if (await matches(pin, fresh, (file) => contains(base, file) || (!!root && file !== root && contains(root, file) && contains(file, base)))) return true;
        return false;
      },
      async recent(fresh = true) {
        if (fresh) meet();
        for (const other of rows()) {
          if (other.synthetic || other.id.startsWith("worktree:")) continue;
          if (other.closedAt && now() - Math.max(other.closedAt, other.changedAt ?? 0) >= (hurried(context) && other.over ? PRESS_QUIET_MS : DAY_MS)) continue;
          if (await matches(other.cwd, fresh, (file) => contains(base, file))) return true;
        }
        return false;
      },
      async busy(fresh = true) {
        for (const pane of await panes()) if (await matches(pane.cwd, fresh, (file) => contains(base, file))) return true;
        return false;
      },
    };
  };
  const discardFile = path.join(home, ".orbit", "cleanup-discards.json");
  const discards = async () => await absent(discardFile) ? {} : JSON.parse(await fsp.readFile(discardFile, "utf8"));
  const forgetDiscard = async (backup) => {
    const records = await discards();
    delete records[backup];
    saveState(discardFile, records);
  };
  const discard = async ({ backup, backupId }) => {
    if (!backup || await absent(backup)) return;
    if (!await directory(backup) || await identity(backup) !== backupId) throw new Error("changed cleanup backup");
    if (!saveState(discardFile, { ...await discards(), [backup]: backupId })) return;
    if (!await directory(backup) || await identity(backup) !== backupId) return;
    await fsp.rm(backup, { recursive: true });
    await forgetDiscard(backup);
  };
  const finish = async (op, removed, replay = false) => {
    const owned = entries.filter((row) => row.deleting?.operation === op.operation);
    if (removed) {
      const { repo, branch, head, savedBy, operation } = op;
      const already = replay && !await absent(log) && (await fsp.readFile(log, "utf8")).split("\n").some((line) => {
        try { return JSON.parse(line).operation === operation; } catch { return false; }
      });
      if (!already) await record("worktree", op.target, { repo, branch, head, savedBy, operation });
      for (const row of owned) row.worktreeDone = true;
    }
    for (const row of owned) delete row.deleting;
    if (save()) await discard(op).catch(warn);
  };
  const rollback = async (op) => {
    await restoreBackup(op, op.phase === "removing", (ids) => {
      Object.assign(op, ids);
      for (const row of entries) if (row.deleting?.operation === op.operation) Object.assign(row.deleting, ids);
      if (!save()) throw new Error("cannot save cleanup recovery");
    });
    if (op.phase === "removing") {
      const paths = await checkoutPaths(git, op.target);
      if (paths.gitdir !== op.gitdir || paths.common !== op.repo || await git(op.target, ["rev-parse", "--verify", "HEAD^{commit}"]) !== op.head) throw new Error("cleanup registration changed");
      const ids = await checkoutIds(paths, op.root, identity);
      for (const row of entries) if (row.deleting?.operation === op.operation) row.checkout = ids;
    }
    await finish(op, false);
  };
  const recover = async () => {
    const tried = new Set();
    for (const entry of entries) {
      const op = entry.deleting;
      if (!op?.operation || tried.has(op.operation)) continue;
      tried.add(op.operation);
      try {
        const base = await normalizeAsync(op.target);
        const root = await rootFor(base, normalizeAsync);
        if (root?.folder !== op.root || !contains(base, await normalizeAsync(entry.cwd)) ||
            !contains(path.join(op.repo, "worktrees"), op.gitdir) ||
            op.backup && (path.dirname(op.backup) !== path.dirname(op.target) || !BACKUP_NAME_RE.test(path.basename(op.backup))) ||
            [...op.moves, ...op.links.map((link) => link.relative)].some((name) => !name || path.isAbsolute(name) || name.split(/[\\/]/).includes(".."))) continue;
        if (await savedSince(op)) await rollback(op);
        else if (op.phase === "verified" || op.phase === "removing" && await verifiedRemoval(git, op, normalizeAsync, absent)) {
          await finish(op, true, true);
        } else if (op.phase === "removing" && await absent(op.target) && await absent(op.gitdir)) {
          continue;
        } else if (!op.backup && !op.links.length && await identity(op.target) !== op.id) {
          for (const other of entries) if (other.deleting?.operation === op.operation) other.worktreeDone = true;
          await finish(op, false);
        } else await rollback(op);
      } catch (error) { warn(error); }
    }
  };
  const disposable = async (file) => {
    const real = await directory(file);
    for (const root of [...worktreeRoots, ...tempRoots()]) {
      if (contains(await normalizeAsync(root), real) || contains(canonical(await resolvePin(root)), real)) return true;
    }
    return false;
  };
  const remember = async (entry) => {
    if (!worktreeRoots.some((root) => contains(canonical(root), canonical(path.resolve(entry.cwd))) || root.includes("~") || entry.cwd.includes("~"))) return;
    const cwd = await normalizeAsync(entry.cwd);
    const root = await rootFor(cwd, normalizeAsync);
    if (!root) return;
    try {
      const paths = await checkoutPaths(git, entry.cwd);
      if (!contains(root.name, await normalizeAsync(paths.target))) return;
      entry.checkout = await checkoutIds(paths, root.folder, identity);
      entry.repo = paths.common;
      save();
    } catch {
      entry.checkout = null;
      save();
    }
  };
  const noteCheckout = (entry) => {
    const noted = remember(entry).catch(warn);
    void enqueue(() => noted);
  };
  // A helper can make the checkout after its pane opened there; a pane already ended says nothing about the folder now.
  const noteLate = (entry) => { if (entry.botId && !entry.closedAt && !entry.checkout) noteCheckout(entry); };
  const resume = async (entry) => {
    const { target, id } = entry.deleting;
    let current = null;
    try { current = await identity(target); } catch (error) { if (error.code !== "ENOENT") throw error; }
    // A different folder at the path is a reuse, never the one being deleted.
    for (const other of entries) {
      if (other.deleting?.target !== target || other.deleting.id !== id) continue;
      delete other.deleting;
      if (current !== id) other.worktreeDone = true;
    }
    save();
    return current === id;
  };
  const prove = async (ask, paths) => checkoutProof(ask, paths, await normalizeAsync(paths.target), normalizeAsync, directory, absent, disposable);
  const lookAt = (ask, cwd) => firstLook(ask, cwd, (paths) => prove(ask, paths));
  const removeWorktree = async (entry, context, retained) => {
    if (entry.worktreeDone) return;
    if (!context.press && (!entry.deleting || entry.kept === "remove error") && RECHECK.has(entry.kept) && now() - (entry.checkedAt ?? 0) < DAY_MS) return;
    if (entry.deleting?.operation || dry && entry.deleting) return kept(entry, entry.deleting.target, "recovery");
    if (entry.deleting && !await resume(entry)) return;
    const { norm } = context;
    if (retained.size) {
      const cwd = await norm(entry.cwd);
      for (const [base, reason] of retained) {
        if (!contains(base, cwd)) continue;
        if (!dry && RECHECK.has(reason)) Object.assign(entry, { kept: reason, checkedAt: now() });
        return;
      }
    }
    const cwd = await norm(entry.cwd);
    const root = await rootFor(cwd, norm);
    if (!root) { entry.worktreeDone = true; return; }
    try { await fsp.lstat(entry.cwd); } catch (error) {
      if (error.code !== "ENOENT") throw error;
      entry.worktreeDone = true;
      return;
    }
    const ask = context.git ?? git;
    const look = context.ahead?.get(entry.cwd) ?? lookAt(ask, entry.cwd);
    let paths;
    try { paths = await look.paths(); } catch (error) {
      if (error.code !== 128 || !error.message.includes("not a git repository")) throw error;
      if (entry.repo || !await absent(path.join(entry.cwd, ".git"))) return kept(entry, entry.cwd, "store");
      entry.worktreeDone = true;
      return;
    }
    const { target } = paths;
    const base = await norm(target);
    if (!contains(base, cwd) || !contains(root.name, base) || base === root.name || !await directory(target)) return;
    if (!await wanted(context, base, target)) return;
    const hold = (reason, detail = {}) => {
      retained.set(base, "");
      return kept(entry, target, reason, detail, "hold");
    };
    const keep = (reason, detail) => {
      retained.set(base, reason);
      if (!dry && RECHECK.has(reason)) entry.checkedAt = now();
      return kept(entry, target, reason, detail);
    };
    // Early gates may share one lookup per sweep; the checks right before a delete stay fresh.
    const { isPinned, recent, busy } = protections(base, context);
    if (KEEP_RE.test(path.basename(target))) return keep("keep name");
    if (await isPinned(false)) return keep("pinned");
    if (await recent(false)) return hold("recent");
    if (await busy(false)) return hold("busy");
    if (!await directory(root.folder)) return hold("root");
    const { common, gitdir } = paths;
    const ids = await checkoutIds(paths, root.folder, identity);
    const owned = [];
    const matches = (other) => Object.keys(ids).every((key) => other?.[key] === ids[key]);
    const owner = async () => {
      for (const row of owned) {
        if (!hasOwnerRecord(row) || await normalizeAsync(row.repo) !== await normalizeAsync(common)) continue;
        if (!contains(base, await normalizeAsync(row.cwd)) || !await directory(row.cwd)) continue;
        if (matches(row.checkout)) return true;
        if (row.checkout === undefined && await normalizeAsync(row.cwd) === base &&
            (await fsp.lstat(target)).birthtimeMs <= row.openedAt && (await fsp.lstat(gitdir)).birthtimeMs <= row.openedAt) return true;
      }
      return false;
    };
    for (const other of rows()) if (!other.worktreeDone && contains(base, await norm(other.cwd))) owned.push(other);
    if (owned.some((row) => row.deleting)) return keep("recovery");
    if (!await owner()) return keep("ownership");
    const proof = await look.proof();
    if (proof.reason) return keep(proof.reason);
    const index = await look.index();
    if (index.reason) return keep(index.reason);
    const sources = new Set();
    for (const file of index.listed) for (let at = file.indexOf("/"); at > 0; at = file.indexOf("/", at + 1)) sources.add(canonical(file.slice(0, at)));
    const rebuilt = (file) => REBUILT_RE.test(path.posix.basename(file)) && !sources.has(canonical(file.replace(/\/$/, "")));
    const changed = new Map();
    const links = new Map();
    const ignored = new Map();
    const onlyCopy = ignoredFile(git, target, index, absent);
    const activity = async (operation = null) => {
      const first = !operation;
      // A write after the last close on purpose is somebody else still at work. File times run a little ahead of this clock, so the pane's own last write can look later than its close.
      const since = Math.max(now() - DAY_MS, ...owned.filter((row) => hurried(context) && row.over).map((row) => row.closedAt + SETTLE_MS));
      const files = (await fsp.readdir(target)).map((name) => path.join(target, name));
      for (const file of [target, ...files,
        path.join(gitdir, "HEAD"), path.join(gitdir, "logs", "HEAD")]) {
        const stat = await statEntry(file);
        if (!stat || stat.mtimeMs > since && changed.get(file) !== stat.mtimeMs) return { reason: "written" };
      }
      const scan = { left: budget.walk ?? SWEEP_BUDGET.walk };
      const seen = new Set();
      let issue = null;
      let location = target;
      scan.check = async (file, stat) => {
        const relative = path.relative(location, file);
        // Later looks find the same files by their stamps.
        if (first && await onlyCopy(file, relative, stat)) issue = { reason: "ignored", file: relative };
        if (stat.isSymbolicLink()) {
          if (!first) issue = { reason: "written" };
          else links.set(relative, { dest: await fsp.readlink(file), id: await identity(file) });
        } else {
          const stamp = stat.isDirectory() ? "dir" : stat.mtimeMs + ":" + stat.size;
          if (first) ignored.set(relative, stamp);
          else if (ignored.get(relative) !== stamp) issue = { reason: "written" };
          seen.add(relative);
        }
      };
      const output = await (first ? look.ignored() : ignoredFiles(git, target));
      if (output && !output.endsWith("\0")) return { reason: "doubt" };
      for (const file of output.split("\0").filter(Boolean)) {
        if (!contains(base, canonical(path.resolve(target, file))) || !rebuilt(file)) return { reason: "ignored", file };
        if (await writtenSince(path.resolve(target, file), since, context.stats, scan, changed)) return { reason: scan.left < 0 ? "walk cap" : "written" };
        if (issue) return issue;
      }
      if (operation?.moves.length) {
        location = path.join(operation.backup, "tree");
        for (const move of operation.moves) {
          if (!await absent(path.join(target, move))) return { reason: "written" };
          if (await writtenSince(path.join(location, move), since, context.stats, scan)) return { reason: scan.left < 0 ? "walk cap" : "written" };
          if (issue) return issue;
        }
      }
      if (ignored.size !== seen.size) return { reason: "written" };
      return null;
    };
    const active = await activity();
    if (active) return active.reason === "written" ? hold("written") : keep(active.reason, active);
    if (await busy(false)) return hold("busy");
    if (await isPinned(false)) return keep("pinned");
    const linked = await linkedInto(target, context) ?? await linkedFromPrimary(target, common, context);
    if (linked) return keep(linked.reason, linked);
    const ext = process.platform !== "win32" && await processInUse([target, base], { context });
    if (ext === "inUse") return hold("busy");
    if (ext) return keep("doubt");
    if (context.press) {
      if (await heldOpen(target)) return hold("busy");
      if (!await free(context, base, target, owned.find((row) => row.botId)?.botId, `${proof.branch} ${proof.head}`)) return hold("written");
      if (dry) return void retained.set(base, "");
    }
    const probe = process.platform === "win32" && await probeMovable(target, probeJournal);
    if (probe) return hold("busy", probe);
    const tracked = new Set(index.listed.map((file) => canonical(path.join(base, file))));
    const op = { operation: crypto.randomUUID(), target, root: root.folder, repo: common, gitdir, ...ids, ...proof, moves: [], links: [] };
    const checkpoint = (phase) => {
      op.phase = phase;
      if (!save()) throw new Error("cannot save cleanup recovery");
    };
    const current = async () => await directory(target) === base && await identity(target) === ids.id && !await busy() && !await isPinned() && !await recent();
    const final = async (last = false) => {
      if (await isPinned()) return { reason: "pinned" };
      if (!await directory(root.folder) || !await current()) return { reason: "busy" };
      const fresh = await checkoutPaths(git, target);
      if (fresh.target !== target || fresh.common !== common || fresh.gitdir !== gitdir ||
          !matches(await checkoutIds(fresh, root.folder, identity)) || !await owner()) return { reason: "ownership" };
      const state = await indexState(git, target);
      if (state.reason) return state;
      if (state.stage !== index.stage) return { reason: "written" };
      const written = await activity(op);
      if (written) return written;
      const checked = await prove(ask, paths);
      if (checked.reason) return checked;
      if (checked.branch !== proof.branch || checked.head !== proof.head || checked.savedBy !== proof.savedBy || checked.tip !== proof.tip) return { reason: "written" };
      const late = await linkedInto(target, context, true) ?? await linkedFromPrimary(target, common, context, true);
      if (late) return late;
      if (context.press && await heldOpen(target)) return { reason: "busy" };
      if (last && (!matches(await checkoutIds(paths, root.folder, identity)) || await identity(op.backup) !== op.backupId)) return { reason: "ownership" };
      if (!await unlinkLinks(target, tracked, current, null, null, () => false)) return { reason: "written" };
      if (!last) {
        const probe = process.platform === "win32" && await probeMovable(target, probeJournal);
        if (probe) return { reason: "busy", ...probe };
      }
      if (await isPinned()) return { reason: "pinned" };
      return await current() ? null : { reason: "busy" };
    };
    const beforeUnlink = async (saved) => {
      const match = links.get(saved.relative);
      if (!match || match.dest !== saved.dest || match.id !== await identity(saved.file)) return false;
      op.links.push(saved);
      checkpoint("unlink");
      return true;
    };
    for (const other of owned) other.deleting = op;
    let held;
    try {
      checkpoint("unlink");
      if (!await unlinkLinks(target, tracked, current, changed, op.links, beforeUnlink) || !await current()) held = { reason: "busy" };
      else {
        const skip = (file) => canonical(path.basename(file)) === MODULES && !sources.has(canonical(file.split(path.sep).join("/"))) && !tracked.has(canonical(path.join(base, file)));
        held = await removeWithBackup(op, skip, final, checkpoint, async () => {
          await git(common, ["worktree", "remove", target]);
          if (!await verifiedRemoval(git, op, normalizeAsync, absent)) throw new Error("incomplete worktree removal");
        }, changed);
      }
    } catch (error) {
      retained.set(base, "remove error");
      if (op.phase !== "verified") await rollback(op);
      throw error;
    }
    if (held) {
      if (held.probe) {
        await restoreLinks(held.probe, op.links, ids.id);
        await finish(op, false);
      } else await rollback(op);
      if (held.reason === "written") for (const row of owned) row.changedAt = now();
      return ["written", "busy"].includes(held.reason) ? hold(held.reason, held) : keep(held.reason, held);
    }
    context.removed++;
    await finish(op, true).catch(warn);
    const share = context.freed.get(base);
    // A backup that could not go yet still holds the files on the disk.
    if (share) share.bytes = Math.max(0, share.bytes - (await freeable(op.backup).catch(() => share.bytes) ?? 0));
  };
  const looseReason = async (target) => {
    const leaf = path.basename(target);
    if (PROBE_RE.test(leaf)) return null;
    const backup = BACKUP_NAME_RE.exec(leaf);
    if (!backup) {
      const dir = await fsp.opendir(target);
      try { return await dir.read() ? null : "empty folder"; } finally { await dir.close(); }
    }
    const names = await fsp.readdir(target, { withFileTypes: true });
    if (!names.length) return "empty folder";
    if ((await discards())[target] === await identity(target) &&
        names.every((entry) => ["tree", "git"].includes(entry.name) && entry.isDirectory())) return "old backup";
    return null;
  };
  const unreadableLoose = new Set();
  const stranded = new Set();
  const readProbes = async () => {
    try {
      const saved = JSON.parse(await fsp.readFile(probesFile, "utf8"));
      if (!Array.isArray(saved)) return [];
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Persisted probe journal entries cross the JSON boundary.
      return saved.filter((item) => item && typeof item.probe === "string" && typeof item.target === "string" && path.isAbsolute(item.probe) && path.isAbsolute(item.target));
    } catch { return []; }
  };
  const writeProbes = async (list) => {
    if (!list.length) {
      try { await fsp.unlink(probesFile); return true; } catch (error) {
        if (error.code === "ENOENT") return true;
      }
    }
    const temporary = `${probesFile}.${process.pid}.tmp`;
    try {
      await fsp.mkdir(path.dirname(probesFile), { recursive: true });
      await fsp.writeFile(temporary, JSON.stringify(list), { mode: 0o600 });
      await fsp.rename(temporary, probesFile);
      return true;
    } catch (error) {
      try { await fsp.unlink(temporary); } catch {}
      warn(error);
      return false;
    }
  };
  const probeJournal = {
    async add(probe, target) {
      const key = canonical(path.resolve(probe));
      const list = (await readProbes()).filter((item) => canonical(path.resolve(item.probe)) !== key);
      list.push({ probe, target });
      return writeProbes(list);
    },
    async drop(probe) {
      const key = canonical(path.resolve(probe));
      const list = await readProbes();
      const next = list.filter((item) => canonical(path.resolve(item.probe)) !== key);
      if (next.length !== list.length) await writeProbes(next);
    },
  };
  const tempRoots = () => [...new Set([tempRoot, ...entries.map((entry) => entry.tempRoot)].filter((root) => path.isAbsolute(root)).map((root) => path.resolve(root)))];
  const probeAllowed = async (probe, target, norm) => {
    const own = PROBE_RE.exec(path.basename(probe))?.[1];
    if (!own || own !== path.basename(target)) return false;
    if (canonical(path.resolve(path.dirname(probe))) !== canonical(path.resolve(path.dirname(target)))) return false;
    if (await rootFor(await norm(target), norm)) return true;
    if (!own.startsWith("wink-")) return false;
    const parent = await norm(path.dirname(target));
    for (const root of tempRoots()) if (await norm(root) === parent) return true;
    return false;
  };
  const restoreProbes = async (norm) => {
    const seen = new Set();
    const attempt = async (probe, target) => {
      const key = canonical(path.resolve(probe));
      if (seen.has(key)) return false;
      seen.add(key);
      let reason = null;
      try {
        const stat = await fsp.lstat(probe);
        if (!stat.isDirectory() || stat.isSymbolicLink() || !await directory(probe)) {
          stranded.delete(key);
          return false;
        }
        reason = await absent(target) ? null : "name taken";
        if (!reason) {
          try { await fsp.rename(probe, target); } catch { reason = await absent(target).catch(() => false) ? "busy" : "name taken"; }
        }
      } catch (error) {
        if (error.code === "ENOENT") { stranded.delete(key); return false; }
        reason = "busy";
      }
      if (!reason) {
        stranded.delete(key);
        await record("restored", target, { probe });
        return false;
      }
      if (!stranded.has(key)) {
        stranded.add(key);
        await record("hold", probe, { reason, target });
      }
      return true;
    };
    const saved = await readProbes();
    const remaining = [];
    let changed = false;
    for (const item of saved) {
      if (!await probeAllowed(item.probe, item.target, norm)) { changed = true; continue; }
      if (await attempt(item.probe, item.target)) remaining.push(item);
      else changed = true;
    }
    if (changed) await writeProbes(remaining);
    const seenRoots = new Set();
    for (const [roots, temp] of [[worktreeRoots, false], [tempRoots(), true]]) {
      for (const root of roots) {
        const rootKey = canonical(path.resolve(root));
        if (seenRoots.has(rootKey)) continue;
        seenRoots.add(rootKey);
        let names = [];
        try { names = await fsp.readdir(root, { withFileTypes: true }); } catch (error) { if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error; }
        for (const item of names) {
          const own = PROBE_RE.exec(item.name)?.[1];
          if (!own || (temp && !own.startsWith("wink-")) || !item.isDirectory()) continue;
          await attempt(path.join(root, item.name), path.join(root, own));
        }
      }
    }
  };
  const cleanLoose = async (target, root, context, measure) => {
    const reason = await looseReason(target);
    if (!reason) return { reason: "unsure", stable: true };
    const before = await fsp.lstat(target, { bigint: true });
    if (now() - Number(before.mtimeMs) < DAY_MS) return { reason: "inUse" };
    if (!await directory(target)) return { reason: "unsure" };
    const { isPinned, recent, busy } = protections(await context.norm(target), context);
    if (await isPinned(false)) return { reason: "pinned" };
    if (await recent(false) || await busy(false)) return { reason: "inUse" };
    // POSIX recursive removal unlinks symlinks without following them.
    const unlink = reason !== "empty folder" && process.platform === "win32";
    const linked = async () => {
      const hold = await linkedInto(target, context, true);
      if (dry) return hold;
      if (hold?.cause !== "unreadable") unreadableLoose.delete(target);
      else if (!unreadableLoose.has(target)) {
        await record("kept", target, hold);
        unreadableLoose.add(target);
      }
      return hold;
    };
    if ((measure || unlink) && await linked()) return { reason: "inUse" };
    const current = async () => await directory(root) && await directory(target) && !await busy() && !await recent() && !await isPinned();
    if (!await current() || !await absent(path.join(target, ".git"))) return { reason: "inUse" };
    const after = await fsp.lstat(target, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || await looseReason(target) !== reason) return { reason: "unsure" };
    const freshBackup = (unlinkedParents) => writtenSince(target, now() - DAY_MS, { dirs: 0 }, { left: budget.walk ?? SWEEP_BUDGET.walk }, unlinkedParents);
    if (dry) return reason === "old backup" && await freshBackup() ? { reason: "inUse" } : { bytes: await size(context, target), id: `${before.dev}:${before.ino}` };
    const unlinkedParents = unlink ? new Map() : null;
    if (unlink && (await freshBackup() || !await unlinkLinks(target, new Set(), current, unlinkedParents))) return { reason: "inUse" };
    if (!unlink && reason !== "empty folder" && await looseReason(target) !== reason) return { reason: "unsure" };
    if (reason === "old backup" && await freshBackup(unlinkedParents)) return { reason: "inUse" };
    const bytes = measure ? await size(context, target) : 0;
    if (await linked() || !await current()) return { reason: "inUse" };
    const latest = await fsp.lstat(target, { bigint: true });
    if (before.dev !== latest.dev || before.ino !== latest.ino || before.mtimeMs !== latest.mtimeMs || await looseReason(target) !== reason) return { reason: "unsure" };
    if (reason === "empty folder") {
      try { await fsp.rmdir(target); } catch (error) {
        if (["ENOTEMPTY", "EEXIST"].includes(error.code)) return { reason: "unsure" };
        throw error;
      }
    } else {
      await fsp.rm(target, { recursive: true });
    }
    if (reason === "old backup") await forgetDiscard(target);
    await record("leftover", target, { reason });
    return { bytes };
  };
  const pendingWorktrees = async (norm) => {
    const covered = [];
    for (const entry of rows()) if (!entry.worktreeDone) covered.push(await norm(entry.cwd));
    return covered;
  };
  // Repositories known to the ledger also find nested worktrees.
  const discoverRows = async (norm) => {
    // Scratch this Wink made that no row owns waits a day like a closed pane.
    const owned = new Set();
    for (const entry of rows()) if (entry.scratch) owned.add(await norm(entry.scratch));
    let found = [];
    try { found = await fsp.readdir(tempRoot, { withFileTypes: true }); } catch (error) { if (error.code !== "ENOENT") throw error; }
    for (const { name } of found.filter((item) => item.isDirectory() && item.name.startsWith("wink-"))) {
      const scratch = path.join(tempRoot, name);
      if (!owned.has(await norm(scratch)) && await ours(scratch)) rows().push({ id: `scratch:${scratch}`, instance, cwd: scratch, tempRoot, scratch, scratchId: dry ? null : takeMarked(scratch), label: name.slice(5), openedAt: now(), closedAt: now(), keep: false, reported: false, worktreeDone: true, orphan: true });
    }
    const repos = new Set(rows().map((entry) => entry.repo).filter(Boolean));
    const covered = await pendingWorktrees(norm);
    const add = (cwd, name, repo) => {
      covered.push(name);
      rows().push({ id: `worktree:${name}`, synthetic: true, instance, cwd, tempRoot, scratch: null, repo, openedAt: now(), closedAt: now(), keep: false, reported: false, scratchDone: true });
    };
    for (const repo of repos) {
      let listed;
      try { listed = await git(repo, ["worktree", "list", "--porcelain"]); } catch { continue; }
      // The first block is the main checkout.
      for (const block of listed.split(/\r?\n\r?\n/).slice(1)) {
        const line = block.split(/\r?\n/).find((candidate) => candidate.startsWith("worktree "));
        if (!line || /^prunable(?: |$)/m.test(block)) continue;
        const cwd = path.resolve(line.slice(9));
        const name = await norm(cwd);
        if (!covered.some((cwd) => contains(name, cwd)) && await rootFor(name, norm)) add(cwd, name, repo);
      }
    }
    return covered;
  };
  const discover = async (context, measure = false, resume = null, overBudget = null) => {
    const { norm } = context;
    const covered = resume ? await pendingWorktrees(norm) : await discoverRows(norm);
    const loose = new Map();
    const seen = new Set();
    const calls = context.stats.calls;
    const startRoot = resume ? worktreeRoots.indexOf(resume.root) : 0;
    let cursor = null;
    for (const [rootIndex, root] of worktreeRoots.entries()) {
      const pending = resume?.root === root ? resume : null;
      let base;
      let children;
      try {
        base = await directory(root);
        if (!base || seen.has(base)) continue;
        seen.add(base);
        if (rootIndex < startRoot) continue;
        children = pending?.children ?? await fsp.readdir(root, { withFileTypes: true });
        if (overBudget && !pending?.children) children.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      } catch (error) { if (error.code === "ENOENT") continue; throw error; }
      const watchedRoot = WATCH && context.index && !context.index.stale && !context.index.doubt
        ? context.index.roots.find((item) => !item.temp && item.normalized === base)
        : null;
      let index = null;
      if (watchedRoot) {
        try {
          if (await rootId(root) === watchedRoot.id) index = context.index;
          else context.index.doubt = "moved";
        } catch (error) {
          if (error.code === "ENOENT") { context.index.doubt = "moved"; continue; }
          throw error;
        }
      }
      let kept = pending?.kept ?? 0;
      const first = pending?.offset ?? (pending ? children.findIndex((child) => child.name >= pending.next) : 0);
      for (let offset = first < 0 ? children.length : first; offset < children.length; offset++) {
        // A fresh link walk can exceed a slice on its own, so always finish one candidate.
        if (overBudget && context.stats.calls > calls && overBudget()) {
          cursor = { root, next: children[offset].name, kept, children, offset };
          break;
        }
        const child = children[offset];
        if (!child.isDirectory() || child.name === ".git" || PROBE_RE.test(child.name)) continue;
        const target = path.join(root, child.name);
        const name = canonical(path.join(base, child.name));
        if (!await rootFor(name, norm) || covered.some((cwd) => contains(name, cwd))) continue;
        if (!await wanted(context, name, target)) {
          if (context.only.stayed.has(name)) loose.set(name, context.only.stayed.get(name));
          continue;
        }
        const active = index && context.index === index && !index.doubt && index.sections.has(name);
        const cached = !measure && active ? index.nonLoose.get(name) : null;
        if (cached) {
          if (cached === "kept") kept++;
          continue;
        }
        const epoch = active ? index.epoch : 0;
        try {
          if (!await absent(path.join(target, ".git"))) {
            if (active && context.index === index && !index.doubt && index.epoch === epoch && index.sections.has(name)) index.nonLoose.set(name, "git");
            continue;
          }
          const result = KEEP_RE.test(child.name) ? { reason: "pinned", stable: true } : await cleanLoose(target, root, context, measure);
          if (result.reason) kept++;
          if (result.stable && active && context.index === index && !index.doubt && index.epoch === epoch && index.sections.has(name)) index.nonLoose.set(name, "kept");
          if (measure) loose.set(name, result.reason ? { name: child.name, reason: result.reason } : { name: child.name, bytes: result.bytes, id: result.id });
        } catch (error) {
          if (error.code === "ENOENT") continue;
          warn(error);
          kept++;
          if (measure) loose.set(name, { name: child.name, reason: "unsure" });
        }
      }
      if (cursor) break;
      if (kept && !dry) await record("non-git", root, { kept });
    }
    return { loose, cursor };
  };
  // One closed row through the checks every delete passes; false while the row is not due.
  const visit = async (entry, context, retained) => {
    if (!entry.closedAt || !hurried(context) && now() - entry.closedAt < DAY_MS || (await livePanes()).some((pane) => pane.id === entry.id)) return false;
    if (now() - entry.closedAt >= (entry.keep ? 3 : 1) * DAY_MS) await removeScratch(entry, true, context);
    try { await removeWorktree(entry, context, retained); } catch (error) {
      if (!dry) entry.checkedAt = now();
      await kept(entry, entry.cwd, "remove error").catch(warn);
      if (!dry) save();
      if (error.code !== "ENOENT") warn(error);
    }
    return true;
  };
  // The folder removeWorktree deletes: the nearest one up from the pane's folder that holds .git, else the first under the worker root.
  const topLevel = async (root, parts) => {
    for (let end = parts.length; end > 1; end--) {
      const dir = path.join(root.folder, ...parts.slice(0, end));
      try {
        await fsp.lstat(path.join(dir, ".git"));
        return dir;
      } catch (error) { if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error; }
    }
    return path.join(root.folder, parts[0]);
  };
  // What a closed row leaves that the sweep may delete: its scratch and its folder under the worker root.
  const leftovers = async (entry, norm) => {
    const found = [];
    if (!entry.closedAt) return found;
    const scratch = entry.scratchDone ? null : await scratchFor(entry, norm);
    if (scratch) found.push({ file: scratch, worktree: false });
    if (!entry.worktreeDone) {
      const cwd = await norm(entry.cwd);
      const root = await rootFor(cwd, norm);
      if (root) found.push({ file: await topLevel(root, path.relative(root.name, cwd).split(path.sep)), worktree: true });
    }
    return found;
  };
  const measureDrive = async () => {
    let dir = worktreeRoots[0];
    for (;;) {
      try {
        const stat = await fsp.statfs(dir);
        const total = stat.bsize * stat.blocks;
        const free = stat.bsize * stat.bavail;
        return Number.isFinite(total) && total > 0 && Number.isFinite(free) && free >= 0 ? { free, total } : null;
      } catch {
        const parent = path.dirname(dir);
        if (parent === dir) return null;
        dir = parent;
      }
    }
  };
  let reading = null;
  const readDrive = () => {
    reading ??= measureDrive().then((drive) => { report = { ...report, drive }; }).finally(() => { reading = null; });
    return Promise.race([reading, sleep(DRIVE_WAIT_MS, undefined, { ref: false })]);
  };
  const snapshot = () => ({ ...report, measuring: !!measuring, cleaning: !!cleaning });
  // Closed rows through the sweep's own checks now, with no slice budget: every one, or only what a measure named. Null when a press overtakes a measure.
  const pass = async (context, only, overtaken = () => false) => {
    const { norm, freed } = context;
    context.press = true;
    context.only = only;
    context.git = listOnce(git);
    retry();
    const loose = (await discover(context, true).catch(warn))?.loose ?? new Map();
    const retained = new Map();
    const stayed = new Map();
    const went = new Map();
    for (const [key, item] of loose) {
      if (item.reason) stayed.set(key, item);
      else went.set(key, { botId: null, bytes: item.bytes, id: item.id });
    }
    const due = async (entry) => {
      for (const { file, worktree } of await leftovers(entry, norm)) if (worktree && !await absent(file) && await wanted(context, await norm(file), file)) return !await absent(entry.cwd);
      return false;
    };
    let pending = rows().slice();
    while (pending.length) {
      const linked = [];
      const before = went.size;
      context.ahead = lookAhead(pending, due, (cwd) => lookAt(context.git, cwd));
      for (const [at, entry] of pending.entries()) {
        if (dry && (stopped || overtaken())) return null;
        await context.ahead.after(pending[at - 1]);
        const left = [];
        for (const { file, worktree } of await leftovers(entry, norm)) {
          const key = await norm(file);
          if (went.has(key) || left.some((item) => item.key === key) || await absent(file)) continue;
          if (await wanted(context, key, file)) left.push({ file, worktree, key });
          else if (only.stayed.has(key)) stayed.set(key, only.stayed.get(key));
        }
        if (!left.length) continue;
        why.clear();
        await visit(entry, context, retained);
        const said = new Map();
        for (const [target, reason] of why) said.set(await norm(target), reason);
        for (const { file, worktree, key } of left) {
          if (dry ? freed.has(key) : await absent(file) && (!worktree || entry.worktreeDone || entry.deleting?.phase === "verified")) {
            stayed.delete(key);
            went.set(key, { ...(freed.get(key) ?? { botId: entry.botId ?? null, bytes: 0 }), id: dry ? await identity(file) : null });
            continue;
          }
          if (said.get(key) === "linked" && !linked.includes(entry)) linked.push(entry);
          // A folder that says nothing is in use only while its pane is open; a closed pane's scratch folder waits a day.
          const open = !entry.closedAt || (await livePanes()).some((pane) => pane.id === entry.id);
          const reason = said.has(key) ? REASONS[said.get(key)] ?? "unsure" : open ? "inUse" : "unsure";
          // A later owner of a shared folder returns before kept(), so it must not overwrite the first owner's reason.
          if (said.has(key) || !stayed.has(key)) stayed.set(key, { name: path.basename(file), reason });
        }
      }
      if (went.size === before) break;
      for (const [base, reason] of retained) if (reason === "linked") retained.delete(base);
      pending = linked;
    }
    why.clear();
    return { went, stayed };
  };
  const total = (went) => [...went.values()].reduce((sum, { bytes }) => sum + bytes, 0);
  // Settings names only what a press would free now, so a measure is that press with nothing deleted.
  const survey = async (only, overtaken) => {
    dry = true;
    try {
      meet();
      copies = entries.map((entry) => ({ ...entry }));
      const found = await fresh((context) => pass(context, only, overtaken));
      if (!found) return;
      const at = now();
      const since = ({ id, files }, before) => before?.id === id && before.files === files ? before.since : at;
      named = { went: new Map([...found.went].map(([key, item]) => [key, { ...item, since: since(item, named?.went.get(key)) }])), stayed: found.stayed };
      const bots = new Map();
      for (const { botId, bytes } of found.went.values()) {
        const bot = bots.get(botId) ?? { botId, bytes: 0, folders: 0 };
        bot.bytes += bytes;
        bot.folders++;
        bots.set(botId, bot);
      }
      report = { ...report, at, total: total(found.went), bots: [...bots.values()].sort((a, b) => b.bytes - a.bytes), drive: await measureDrive(), failed: false };
    } catch (error) {
      warn(error);
      // A measure that throws is reported, not started again on every ask, so Settings shows the failure instead of measuring forever.
      named = null;
      report = { ...report, at: now(), failed: true };
    } finally { dry = false; copies = null; }
  };
  const measure = () => measuring ??= enqueue(() => survey(null, () => cleaning && named)).finally(() => { measuring = null; }).then(snapshot);
  /** Takes what the measure at `shown` named, null for nothing; a folder named or changed only since waits for a press that shows it. */
  const clean = (shown = report.at) => cleaning ??= enqueue(async () => {
    if (!named) {
      shown = null;
      await survey(null);
    }
    if (!named) return;
    const { went, stayed } = await fresh(async (context) => {
      await restoreProbes(context.norm).catch(warn);
      await recover();
      const done = await pass(context, { went: new Map([...named.went].filter(([, { since }]) => shown && since <= shown)), stayed: named.stayed });
      entries = entries.filter((entry) => !entry.closedAt || !entry.scratchDone || !entry.worktreeDone);
      save();
      return done;
    });
    const groups = REASON_ORDER.map((reason) => ({ reason, names: [...stayed.values()].filter((item) => item.reason === reason).map((item) => item.name) })).filter((group) => group.names.length);
    // A named folder that stayed is still worth a press.
    await survey({ went: new Map([...named.went].filter(([key]) => !went.has(key))), stayed: named.stayed });
    report = { ...report, cleaned: { at: now(), freed: total(went), removed: went.size, kept: groups.map(({ reason, names }) => ({ reason, count: names.length, names: names.slice(0, 3) })) } };
  }).finally(() => { cleaning = null; }).then(snapshot);
  const sweep = () => enqueue(() => fresh(async (context) => {
    const cpu = process.threadCpuUsage();
    const begun = performance.now();
    const overBudget = () => context.stats.dirs - context.built.dirs > budget.dirs || performance.now() - begun - context.built.ms > budget.ms;
    await restoreProbes(context.norm).catch(warn);
    await recover();
    if (!cursor && !looseCursor) retry();
    if (!looseCursor) {
      const retained = new Map();
      const start = Math.max(0, entries.indexOf(cursor));
      let processed = 0;
      cursor = null;
      let pending = entries.slice(start);
      let retryPass = false;
      while (pending.length) {
        const linked = [];
        const removedBefore = context.removed;
        for (const entry of pending) {
          if (processed && overBudget()) {
            if (!retryPass) cursor = entry;
            break;
          }
          why.clear();
          if (await visit(entry, context, retained)) {
            processed++;
            if ([...why.values()].includes("linked")) linked.push(entry);
          }
        }
        why.clear();
        if (cursor || context.removed === removedBefore || !linked.length || overBudget()) break;
        for (const [base, reason] of retained) if (reason === "linked") retained.delete(base);
        pending = linked;
        retryPass = true;
      }
    }
    if (!cursor) looseCursor = (await discover(context, false, looseCursor, overBudget).catch(warn))?.cursor ?? null;
    entries = entries.filter((entry) => !entry.closedAt || !entry.scratchDone || !entry.worktreeDone);
    save();
    const { stats } = context;
    if (stats.calls) await record("links", undefined, { ...stats, ms: Math.round(stats.ms) });
    // Resting as long as the slice ran keeps the sweep at half duty however small its slices.
    const rest = Math.min(FOLLOW_MS, Math.max(1_000, Math.round(performance.now() - begun)));
    const done = !cursor && !looseCursor;
    if (!done) {
      await record("budget", undefined, { dirs: stats.dirs, ms: Math.round(performance.now() - begun) });
      if (started && !stopped) {
        cancel(timer);
        timer = schedule(tick, rest);
        timer.unref?.();
      }
    }
    const { user, system } = process.threadCpuUsage(cpu);
    await record("sweep", undefined, { cpuMs: Math.round((user + system) / 1_000) });
    const loose = looseCursor && { root: looseCursor.root, next: looseCursor.next, kept: looseCursor.kept };
    saveState(stamp, { at: now(), done, rest, loose });
  }));
  const tick = () => {
    if (stopped) return;
    void sweep();
    timer = schedule(tick, SWEEP_MS);
    timer.unref?.();
  };
  return {
    opened(session) {
      const root = resolveTempRoot(session.tempRoot || tempRoot);
      const entry = { id: session.id, instance, botId: session.botId, label: session.label, cwd: session.cwd, tempRoot: root, scratch: nick(session.label) ? path.resolve(root, `wink-${nick(session.label)}`) : null, scratchId: null, openedAt: now(), closedAt: null, keep: false, reported: false };
      if (entry.scratch) entry.scratchId = takeMarked(entry.scratch);
      entries.push(entry);
      save();
      if (entry.botId) noteCheckout(entry);
      peak?.live(entries.filter((entry) => !entry.closedAt && entry.instance === instance).length);
    },
    mark,
    /** Whether nothing in a folder is lost with its helper: no repository, or a clean one whose commits a branch holds. */
    async saved(cwd) {
      try {
        if (!(await fsp.stat(cwd)).isDirectory()) return false;
        let repo = path.resolve(cwd);
        while (await absent(path.join(repo, ".git"))) {
          if (path.dirname(repo) === repo) return true;
          repo = path.dirname(repo);
        }
        if (await git(repo, ["status", "--porcelain", "--untracked-files=normal"])) return false;
        return Boolean(await git(repo, ["symbolic-ref", "-q", "HEAD"]).catch(() => git(repo, ["for-each-ref", "--contains", "HEAD", "--count=1", "refs/heads", "refs/remotes"])));
      } catch { return false; }
    },
    exited(session) {
      const entry = entries.findLast((candidate) => candidate.id === session.id);
      if (entry && !entry.closedAt) { noteLate(entry); entry.closedAt = now(); save(); }
    },
    closed(session, keep = false) {
      const entry = entries.findLast((candidate) => candidate.id === session.id);
      if (!entry) return Promise.resolve();
      noteLate(entry);
      Object.assign(entry, { closedAt: now(), over: true, keep: keep === true, reported: !!session.reportAt && session.reportAt >= (session.stallArmedAt || 0) && session.autoReported !== false });
      save();
      if (!entry.reported || entry.keep) return Promise.resolve();
      // Closes that queue together share one link index.
      if (closing) {
        closing.entries.push(entry);
        return closing.done;
      }
      const batch = { entries: [entry] };
      closing = batch;
      batch.done = enqueue(() => {
        if (closing === batch) closing = null;
        return fresh(async (context) => { for (const item of batch.entries) await removeScratch(item, true, context); });
      });
      return batch.done;
    },
    start(openPanes) {
      panes = openPanes;
      started = true;
      if (timer) cancel(timer);
      save();
      let due = 1_000;
      try {
        const { at, done, rest = FOLLOW_MS, loose } = JSON.parse(fs.readFileSync(stamp, "utf8"));
        if (Number.isFinite(at)) due = Math.min(SWEEP_MS, Math.max(1_000, at + (done ? SWEEP_MS : Math.min(FOLLOW_MS, rest)) - now()));
        // oxlint-disable-next-line anti-slop/no-runtime-typeof -- The checkpoint comes from a persisted stamp.
        if (done === false && loose && worktreeRoots.includes(loose.root) && typeof loose.next === "string" && Number.isSafeInteger(loose.kept) && loose.kept >= 0) {
          looseCursor ??= { root: loose.root, next: loose.next, kept: loose.kept };
        }
      } catch {}
      timer = schedule(tick, due);
      timer.unref?.();
    },
    sweep,
    storage() {
      if (!measuring && !cleaning && (report.at === null || now() - report.at > MEASURE_MS)) void measure();
      return snapshot();
    },
    readDrive,
    measure,
    clean,
    flush: () => tail,
    dispose() {
      stopped = true;
      cancel(timer);
      for (const handle of retries) cancel(handle);
      retries.clear();
      for (const context of live) for (const { close } of [context, ...context.projects.values()]) close();
      if (linkIndex) shut(linkIndex);
      linkIndex = null;
    },
  };
}

const pick = (session) => ({ id: session.id, botId: session.botId, label: session.label, cwd: session.cwd, tempRoot: session.tempRoot, reportAt: session.reportAt, stallArmedAt: session.stallArmedAt, autoReported: session.autoReported });

export function createPaneCleanupWorker({ warn = () => {}, instance = process.defaultApp ? process.env.OMB_USER_DATA || "dev" : "app", ...options }) {
  const worker = new Worker(new URL(import.meta.url), { workerData: { paneCleanup: { ...options, instance } } });
  const pending = new Map();
  let panes = () => [];
  let next = 0;
  let gone = false;
  const post = (message) => { if (!gone) worker.postMessage(message); };
  const call = (type, fields = {}) => {
    if (gone) return Promise.resolve();
    const id = ++next;
    worker.ref();
    return new Promise((resolve) => {
      pending.set(id, resolve);
      worker.postMessage({ type, id, ...fields });
    });
  };
  worker.on("message", (message) => {
    if (message.type === "warn") warn(message.error);
    else if (message.type === "panes") post({ type: "panes", id: message.id, panes: panes().map(({ id, label, cwd, closed }) => ({ id, label, cwd, closed })) });
    else {
      pending.get(message.id)?.(message.value);
      pending.delete(message.id);
      if (!pending.size) worker.unref();
    }
  });
  worker.on("error", warn);
  worker.on("exit", () => {
    gone = true;
    for (const resolve of pending.values()) resolve();
    pending.clear();
  });
  worker.unref();
  return {
    opened: (session) => post({ type: "opened", session: pick(session) }),
    mark: (scratch) => post({ type: "mark", scratch }),
    exited: (session) => post({ type: "exited", session: pick(session) }),
    saved: (cwd) => call("saved", { cwd }),
    closed: (session, keep = false) => call("closed", { session: pick(session), keep }),
    start(openPanes) {
      panes = openPanes;
      post({ type: "start" });
    },
    sweep: () => call("sweep"),
    storage: () => call("storage"),
    clean: (at) => call("clean", { at }),
    flush: () => call("flush"),
    dispose() {
      gone = true;
      return worker.terminate();
    },
  };
}

if (!isMainThread && workerData?.paneCleanup) {
  // Electron opens an .asar like a folder and never closes it, and an open file keeps its folder from going.
  process.noAsar = true;
  const { dataDir, ...options } = workerData.paneCleanup;
  const asks = new Map();
  let next = 0;
  const panes = () => new Promise((resolve) => {
    const id = ++next;
    asks.set(id, resolve);
    parentPort.postMessage({ type: "panes", id });
  });
  // The worker has its thread to itself, so that thread's CPU at rest is what the watchers cost.
  const cpu = () => { const { user, system } = process.threadCpuUsage(); return (user + system) / 1_000; };
  const cleanup = createPaneCleanup({ ...options, cpu, peakFile: path.join(dataDir, "worker-peak.json"), pinned: () => readCleanupPins(dataDir), warn: (error) => parentPort.postMessage({ type: "warn", error: error?.stack || String(error) }) });
  parentPort.on("message", async ({ type, id, session, keep, cwd, scratch, at, panes: open }) => {
    if (type === "panes") {
      asks.get(id)?.(open);
      asks.delete(id);
      return;
    }
    if (type === "opened") cleanup.opened(session);
    else if (type === "mark") cleanup.mark(scratch);
    else if (type === "exited") cleanup.exited(session);
    else if (type === "start") cleanup.start(panes);
    else if (type === "closed") await cleanup.closed(session, keep);
    else if (type === "sweep") await cleanup.sweep();
    else if (type === "flush") await cleanup.flush();
    // Clean up answers at once; Settings asks again until it is done.
    else if (type === "clean") void cleanup.clean(at);
    else if (type === "storage") await cleanup.readDrive();
    const value = type === "saved" ? await cleanup.saved(cwd) : ["storage", "clean"].includes(type) ? cleanup.storage() : undefined;
    if (id) parentPort.postMessage({ type: "done", id, value });
  });
}
