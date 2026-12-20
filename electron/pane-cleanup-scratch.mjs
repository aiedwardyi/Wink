import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { checkoutPaths } from "./pane-cleanup-git.mjs";

const canonical = (file) => process.platform === "win32" ? file.toLowerCase() : file;
const contains = (root, file) => file === root || file.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);

const MARK = ".wink-scratch";

function scratchId({ dev, ino, birthtimeNs }) {
  const id = `${dev}:${ino}`;
  return birthtimeNs > 0n ? `${id}:${birthtimeNs}` : id;
}

export function scratchMarks(instance, warn) {
  const marked = new Map();
  return {
    mark(scratch) {
      try {
        const real = fs.realpathSync.native(scratch);
        const stat = fs.lstatSync(scratch, { bigint: true });
        if (!stat.isDirectory()) return;
        const id = scratchId(stat);
        fs.writeFileSync(path.join(real, MARK), JSON.stringify({ instance, scratch: real, id }), { mode: 0o600 });
        marked.set(canonical(real), id);
      } catch (error) { warn(error); }
    },
    takeMarked(file) {
      try {
        const name = canonical(fs.realpathSync.native(file));
        const id = marked.get(name) ?? null;
        marked.delete(name);
        return id;
      } catch { return null; }
    },
    async ours(scratch) {
      try {
        const mark = JSON.parse(await fsp.readFile(path.join(scratch, MARK), "utf8"));
        if (mark.instance !== instance || canonical(await fsp.realpath(mark.scratch)) !== canonical(await fsp.realpath(scratch))) return false;
        return await matchesScratch(scratch, mark.id);
      } catch { return false; }
    },
  };
}

export async function matchesScratch(file, id) {
  if (!id) return true;
  const stat = await fsp.lstat(file, { bigint: true });
  return id === scratchId(stat) || id === `${stat.dev}:${stat.ino}`;
}

// Linked-worktree registrations inside the scratch must not point outside it.
export async function scratchStore(target, { directory, absent }) {
  const base = await directory(target);
  if (!base) return true;
  const pending = [target];
  while (pending.length) {
    const dir = pending.pop();
    for await (const item of await fsp.opendir(dir)) {
      const file = path.join(dir, item.name);
      if (item.name === "worktrees" && (path.basename(dir) === ".git" || !await absent(path.join(dir, "HEAD")))) {
        if (!await directory(file)) return true;
        for (const name of await fsp.readdir(file)) {
          const admin = path.join(file, name);
          if (!await directory(admin)) return true;
          const pointerFile = path.join(admin, "gitdir");
          if (!(await fsp.lstat(pointerFile)).isFile()) return true;
          const pointer = (await fsp.readFile(pointerFile, "utf8")).trimEnd();
          if (!pointer || !contains(base, canonical(await fsp.realpath(path.resolve(admin, pointer))))) return true;
        }
      }
      if (item.isDirectory() && !item.isSymbolicLink()) pending.push(file);
    }
  }
  return false;
}

async function repoDirs(target) {
  const found = [];
  const pending = [target];
  while (pending.length) {
    const dir = pending.pop();
    const items = [];
    try { for await (const item of await fsp.opendir(dir)) items.push(item); } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    const names = new Set(items.map((item) => item.name));
    if (names.has(".git")) found.push({ dir, bare: false });
    else if (["HEAD", "objects", "refs"].every((name) => names.has(name))) found.push({ dir, bare: true });
    for (const item of items) {
      if (!item.isDirectory() || item.isSymbolicLink() || item.name === ".git") continue;
      pending.push(path.join(dir, item.name));
    }
  }
  return found;
}

async function saved(git, dir, others, commit) {
  if (await git(dir, ["for-each-ref", "--contains=" + commit, "--format=%(refname)", "refs/remotes"])) return true;
  for (const other of others) {
    try {
      if (await git(other, ["for-each-ref", "--contains=" + commit, "--format=%(refname)"])) return true;
    } catch { /* that repo has never seen the commit */ }
  }
  return false;
}

// Checking the tips covers their ancestors too. Older stashes only appear in the stash reflog.
export async function scratchRepoReason(target, { git, others, norm, tracked }) {
  try {
    const repos = await repoDirs(target);
    if (!repos.length) return null;
    const base = await norm(target);
    const outside = new Set();
    for (const other of others) {
      const real = await fsp.realpath(other).catch(() => null);
      if (real && !contains(base, await norm(real))) outside.add(real);
    }
    const pending = [];
    for (const { dir, bare } of repos) {
      const common = bare ? dir : (await checkoutPaths(git, dir)).common;
      if (bare && await git(dir, ["rev-parse", "--is-bare-repository"]) !== "true") return "store";
      const external = !contains(base, await norm(await fsp.realpath(common)));
      if (!bare) {
        const status = await git(dir, ["status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=none"]);
        if (status && !(dir === target && status === `?? ${MARK}\0`)) return "dirty";
        if (tracked) {
          const files = await git(dir, ["ls-files", "--stage", "-z"]);
          for (const row of files.split("\0")) {
            if (row.startsWith("120000 ")) tracked.add(canonical(path.join(dir, row.slice(row.indexOf("\t") + 1))));
          }
        }
      }
      const tips = await git(dir, ["rev-list", "--no-walk=unsorted", ...(external ? ["--single-worktree"] : []), "--exclude=refs/remotes/*", "--all"]);
      const stash = await git(dir, ["for-each-ref", "--format=%(refname)", "refs/stash"]);
      const stashes = stash ? await git(dir, ["reflog", "show", "--format=%H", "refs/stash"]) : "";
      const refs = new Set([...tips.split("\n"), ...stashes.split("\n")].filter(Boolean));
      pending.push({ dir, refs, stores: external ? [common, ...outside] : outside });
    }
    for (const { dir, refs, stores } of pending) {
      for (const commit of refs) if (!await saved(git, dir, stores, commit)) return "unpushed";
    }
    return null;
  } catch { return "store"; }
}
