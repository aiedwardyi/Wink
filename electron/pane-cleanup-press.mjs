import fsp from "node:fs/promises";
import { checkoutPaths, ignoredFiles, indexState } from "./pane-cleanup-git.mjs";

const LOOKS = 8;

// Windows refuses to rename a folder, even to its own name, while a process has a working folder or an open file inside.
export async function heldOpen(target) {
  if (process.platform !== "win32") return false;
  try {
    await fsp.rename(target, target);
    return false;
  } catch (error) {
    if (["EBUSY", "EPERM", "EACCES"].includes(error.code)) return true;
    throw error;
  }
}

const once = (make) => {
  let made;
  return () => made ??= make();
};

// What the checks ask git first about one folder, each question once and only when it is reached.
export function firstLook(git, cwd, prove) {
  const paths = once(() => checkoutPaths(git, cwd));
  const proof = once(async () => prove(await paths()));
  const index = once(async () => indexState(git, (await paths()).target));
  const ignored = once(async () => ignoredFiles(git, (await paths()).target));
  const all = async () => { if (!(await proof()).reason && !(await index()).reason) await ignored(); };
  return { paths, proof, index, ignored, all };
}

// Listing every worktree is slow in a big repository, so one press asks each repository once.
export function listOnce(git) {
  const lists = new Map();
  return (cwd, args) => {
    if (args[0] !== "worktree" || args[1] !== "list") return git(cwd, args);
    if (!lists.has(cwd)) lists.set(cwd, git(cwd, args));
    return lists.get(cwd);
  };
}

// Git answers for the next few folders while one is judged. Every answer is asked again right before a delete.
export function lookAhead(items, due, look) {
  const looks = new Map();
  const asked = new Set();
  let next = 0;
  return {
    get: (cwd) => looks.get(cwd),
    async after(item) {
      looks.delete(item?.cwd);
      while (next < items.length && looks.size < LOOKS) {
        const ahead = items[next++];
        if (asked.has(ahead.cwd) || !await due(ahead)) continue;
        asked.add(ahead.cwd);
        looks.set(ahead.cwd, look(ahead.cwd));
        looks.get(ahead.cwd).all().catch(() => {});
      }
    },
  };
}
