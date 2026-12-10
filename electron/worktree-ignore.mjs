import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const WORKTREE_IGNORE_FILE = ".ignore";
// Anchored to the worktree root so parent searches skip its children while searches inside a worktree still match.
const WORKTREE_IGNORE_RULE = "/*";
const WORKTREE_IGNORE_CONTENT = "# Managed by Wink: skip worktrees in parent searches.\n/*\n";

const canonical = (file) => (process.platform === "win32" ? file.toLowerCase() : file);
const hasRule = (text) => text.split(/\r?\n/).some((line) => line.trim() === WORKTREE_IGNORE_RULE);
const mergeContent = (existing) => (existing.length === 0
  ? WORKTREE_IGNORE_CONTENT
  : `${existing.endsWith("\n") ? existing : `${existing}\n`}${WORKTREE_IGNORE_CONTENT}`);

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

function readRegularFileSync(file) {
  try {
    const target = fs.lstatSync(file);
    if (target.isSymbolicLink() || !target.isFile()) return { skip: true, text: null };
    return { skip: false, text: fs.readFileSync(file, "utf8") };
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return { skip: false, text: null };
    throw error;
  }
}

async function readRegularFile(file) {
  try {
    const target = await fsp.lstat(file);
    if (target.isSymbolicLink() || !target.isFile()) return { skip: true, text: null };
    return { skip: false, text: await fsp.readFile(file, "utf8") };
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return { skip: false, text: null };
    throw error;
  }
}

function ensureWorktreeIgnoreSync(root, { home } = {}) {
  if (!root || !path.isAbsolute(root)) return false;
  const resolved = path.resolve(root);
  if (resolved === path.parse(resolved).root || (home && canonical(resolved) === canonical(path.resolve(home)))) return false;
  const file = path.join(resolved, WORKTREE_IGNORE_FILE);
  let state = readRegularFileSync(file);
  if (state.skip) return false;
  if (state.text !== null && hasRule(state.text)) return false;
  if (samePathSync(resolved, home)) return false;
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  // Never write .ignore into a git checkout itself.
  try {
    fs.lstatSync(path.join(resolved, ".git"));
    return false;
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  }
  if (state.text === null) {
    // Exclusive create avoids symlink TOCTOU and concurrent rename EPERM on Windows.
    try {
      fs.writeFileSync(file, WORKTREE_IGNORE_CONTENT, { flag: "wx", mode: 0o644 });
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      state = readRegularFileSync(file);
      if (state.skip || (state.text !== null && hasRule(state.text))) return false;
    }
  }
  const tmp = path.join(resolved, `.ignore.${process.pid}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, mergeContent(state.text ?? ""), { mode: 0o644 });
    fs.renameSync(tmp, file);
    return true;
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    try {
      const after = readRegularFileSync(file);
      if (!after.skip && after.text !== null && hasRule(after.text)) return false;
    } catch {}
    throw error;
  }
}

async function ensureWorktreeIgnore(root, { home } = {}) {
  if (!root || !path.isAbsolute(root)) return false;
  const resolved = path.resolve(root);
  if (resolved === path.parse(resolved).root || (home && canonical(resolved) === canonical(path.resolve(home)))) return false;
  const file = path.join(resolved, WORKTREE_IGNORE_FILE);
  let state = await readRegularFile(file);
  if (state.skip) return false;
  if (state.text !== null && hasRule(state.text)) return false;
  if (await samePath(resolved, home)) return false;
  let stat;
  try {
    stat = await fsp.lstat(resolved);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  // Never write .ignore into a git checkout itself.
  try {
    await fsp.lstat(path.join(resolved, ".git"));
    return false;
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  }
  if (state.text === null) {
    // Exclusive create avoids symlink TOCTOU and concurrent rename EPERM on Windows.
    try {
      await fsp.writeFile(file, WORKTREE_IGNORE_CONTENT, { flag: "wx", mode: 0o644 });
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      state = await readRegularFile(file);
      if (state.skip || (state.text !== null && hasRule(state.text))) return false;
    }
  }
  const tmp = path.join(resolved, `.ignore.${process.pid}.${randomUUID()}.tmp`);
  try {
    await fsp.writeFile(tmp, mergeContent(state.text ?? ""), { mode: 0o644 });
    await fsp.rename(tmp, file);
    return true;
  } catch (error) {
    try { await fsp.unlink(tmp); } catch {}
    const after = await readRegularFile(file).catch(() => null);
    if (after && !after.skip && after.text !== null && hasRule(after.text)) return false;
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
