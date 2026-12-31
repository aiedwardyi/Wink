import { lstat, readlink, realpath, rename, rmdir, symlink, unlink } from "node:fs/promises";
import { sep } from "node:path";

/** Points a junction at a new folder, and never touches one that leads out of "owner". */
export async function junction(path: string, target: string, owner: string) {
  const found = await lstat(path).catch(() => null);
  if (found?.isSymbolicLink()) {
    const old = await realpath(path).catch(() => readlink(path));
    const inside = (dir: string) => (old + sep).toLowerCase().startsWith((dir + sep).toLowerCase());
    if (!inside(await realpath(owner))) throw new Error(path + " leads to a folder of somebody else");
    if (old.toLowerCase() === (await realpath(target)).toLowerCase()) return;
    const next = path + ".wink-next", last = path + ".wink-last";
    for (const link of [next, last]) await unlink(link).catch(() => {});
    await symlink(target, next, "junction");
    // Windows replaces no folder by a rename.
    await rename(path, last);
    await rename(next, path).catch(async (error) => { await rename(last, path); throw error; });
    return unlink(last).catch(() => {});
  }
  // Only an empty folder goes.
  if (found) await rmdir(path);
  await symlink(target, path, "junction");
}
