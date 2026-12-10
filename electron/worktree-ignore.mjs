import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const WORKTREE_IGNORE_FILE = ".ignore";
// Anchored to the worktree root so parent searches skip its children while searches inside a worktree still match.
const WORKTREE_IGNORE_CONTENT = "# Managed by Wink: skip worktrees in parent searches.\n/*\n";
const PROJECT_MARKERS = [".git", "package.json"];

const canonical = (file) => (process.platform === "win32" ? file.toLowerCase() : file);

function samePathSync(a, b) {
  if (!a || !b) return false;
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  if (canonical(resolvedA) === canonical(resolvedB)) return true;
  try {
    return canonical(fs.realpathSync.native(resolvedA)) === canonical(fs.realpathSync.native(resolvedB));
  } catch {
    return false;
  }
}

async function samePath(a, b) {
  if (!a || !b) return false;
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  if (canonical(resolvedA) === canonical(resolvedB)) return true;
  try {
    return canonical(await fsp.realpath(resolvedA)) === canonical(await fsp.realpath(resolvedB));
  } catch {
    return false;
  }
}

function worktreeIgnoreRoots({ home, worktreeRoot } = {}) {
  const roots = [];
  const seen = new Set();
  for (const candidate of [worktreeRoot, home ? path.join(home, "orbit-wt") : null]) {
    if (!candidate || !path.isAbsolute(candidate)) continue;
    const resolved = path.resolve(candidate);
    const key = canonical(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(resolved);
  }
  return roots;
}

function entryExistsSync(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

async function entryExists(file) {
  try {
    await fsp.lstat(file);
    return true;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

function hasProjectAncestorSync(start) {
  let dir = start;
  for (;;) {
    for (const marker of PROJECT_MARKERS) {
      if (entryExistsSync(path.join(dir, marker))) return true;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

async function hasProjectAncestor(start) {
  let dir = start;
  for (;;) {
    for (const marker of PROJECT_MARKERS) {
      if (await entryExists(path.join(dir, marker))) return true;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function isInsideProjectSync(resolved) {
  if (hasProjectAncestorSync(resolved)) return true;
  let real;
  try {
    real = fs.realpathSync.native(resolved);
  } catch {
    return false;
  }
  return canonical(real) !== canonical(resolved) && hasProjectAncestorSync(real);
}

async function isInsideProject(resolved) {
  if (await hasProjectAncestor(resolved)) return true;
  let real;
  try {
    real = await fsp.realpath(resolved);
  } catch {
    return false;
  }
  return canonical(real) !== canonical(resolved) && await hasProjectAncestor(real);
}

function ensureWorktreeIgnoreSync(root, { home } = {}) {
  if (!root || !path.isAbsolute(root)) return false;
  const resolved = path.resolve(root);
  if (resolved === path.parse(resolved).root || (home && canonical(resolved) === canonical(path.resolve(home)))) return false;
  const file = path.join(resolved, WORKTREE_IGNORE_FILE);
  if (entryExistsSync(file)) return false;
  if (samePathSync(resolved, home)) return false;
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  if (isInsideProjectSync(resolved)) return false;
  // Create-only: never read, append to, or rewrite an existing .ignore.
  try {
    fs.writeFileSync(file, WORKTREE_IGNORE_CONTENT, { flag: "wx", mode: 0o644 });
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
}

async function ensureWorktreeIgnore(root, { home } = {}) {
  if (!root || !path.isAbsolute(root)) return false;
  const resolved = path.resolve(root);
  if (resolved === path.parse(resolved).root || (home && canonical(resolved) === canonical(path.resolve(home)))) return false;
  const file = path.join(resolved, WORKTREE_IGNORE_FILE);
  if (await entryExists(file)) return false;
  if (await samePath(resolved, home)) return false;
  let stat;
  try {
    stat = await fsp.lstat(resolved);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  if (await isInsideProject(resolved)) return false;
  // Create-only: never read, append to, or rewrite an existing .ignore.
  try {
    await fsp.writeFile(file, WORKTREE_IGNORE_CONTENT, { flag: "wx", mode: 0o644 });
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
}

export function ensureWorktreeRootsIgnoreSync({ home, worktreeRoot, warn = () => {} } = {}) {
  let wrote = false;
  for (const root of worktreeIgnoreRoots({ home, worktreeRoot })) {
    try {
      if (ensureWorktreeIgnoreSync(root, { home })) wrote = true;
    } catch (error) {
      warn(error);
    }
  }
  return wrote;
}

export async function ensureWorktreeRootsIgnore({ home, worktreeRoot, warn = () => {} } = {}) {
  let wrote = false;
  for (const root of worktreeIgnoreRoots({ home, worktreeRoot })) {
    try {
      if (await ensureWorktreeIgnore(root, { home })) wrote = true;
    } catch (error) {
      warn(error);
    }
  }
  return wrote;
}
