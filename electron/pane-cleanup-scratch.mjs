import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { checkoutPaths, ignoredFile, ignoredFiles } from "./pane-cleanup-git.mjs";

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
export async function scratchStoreReason(target, { directory, absent, since, changed }) {
  const base = await directory(target);
  if (!base) return "store";
  let recent = false;
  let content = false;
  const pending = [target];
  while (pending.length) {
    const dir = pending.pop();
    if (since !== null && !recent) {
      const { mtimeMs } = await fsp.lstat(dir);
      recent = mtimeMs > since && changed.get(dir) !== mtimeMs;
    }
    for await (const item of await fsp.opendir(dir)) {
      const file = path.join(dir, item.name);
      if (since !== null && !item.isDirectory() && !(dir === target && item.name === MARK)) {
        content = true;
        if (recent || (await fsp.lstat(file)).mtimeMs > since) return "written";
      }
      if (item.name === "worktrees" && (path.basename(dir) === ".git" || !await absent(path.join(dir, "HEAD")))) {
        if (!await directory(file)) return "store";
        for (const name of await fsp.readdir(file)) {
          const admin = path.join(file, name);
          if (!await directory(admin)) return "store";
          const pointerFile = path.join(admin, "gitdir");
          if (!(await fsp.lstat(pointerFile)).isFile()) return "store";
          const pointer = (await fsp.readFile(pointerFile, "utf8")).trimEnd();
          if (!pointer || !contains(base, canonical(await fsp.realpath(path.resolve(admin, pointer))))) return "store";
        }
      }
      if (item.isDirectory() && !item.isSymbolicLink()) pending.push(file);
    }
  }
  return recent && content ? "written" : null;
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
export async function scratchRepoReason(target, { git, others, norm, tracked, absent }) {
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
        const files = await git(dir, ["ls-files", "--stage", "-z"]);
        const listed = files.split("\0").filter(Boolean).map((row) => {
          const file = row.slice(row.indexOf("\t") + 1);
          if (row.startsWith("120000 ")) tracked?.add(canonical(path.join(dir, file)));
          return file;
        });
        const { rebuilt, onlyCopy } = ignoredFile(git, dir, { listed }, absent, canonical);
        const ignored = (await ignoredFiles(git, dir)).split("\0").filter((file) => file && !(dir === target && file === MARK));
        if (!ignored.every(rebuilt)) return "ignored";
        while (ignored.length) {
          const file = path.resolve(dir, ignored.pop());
          if (!contains(canonical(dir), canonical(file))) return "ignored";
          const stat = await fsp.lstat(file);
          if (await onlyCopy(file, path.relative(dir, file), stat)) return "ignored";
          if (stat.isDirectory()) for (const name of await fsp.readdir(file)) ignored.push(path.join(file, name));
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
