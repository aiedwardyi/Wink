// A Windows installer renames the running launcher aside and copies the new one in. Stopped mid-copy,
// it leaves the working launcher under the aside name and a broken file in its place.
import { existsSync, readdirSync, renameSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const identity = (file: string) => {
  try {
    const stat = statSync(file);
    return stat.isFile() ? `${stat.ino}:${stat.size}:${stat.mtimeMs}` : null;
  } catch {
    return null;
  }
};

/** Notes the launcher before an install. The call it returns puts that same file back and keeps what replaced it under the aside name. */
export function keepLauncher(file: string | null): () => boolean {
  const before = file && identity(file);
  return () => {
    if (!file || !before || identity(file) === before) return false;
    const dir = dirname(file);
    const name = basename(file).toLowerCase();
    try {
      const aside = readdirSync(dir).map((entry) => join(dir, entry))
        .find((entry) => entry !== file && basename(entry).toLowerCase().startsWith(name) && identity(entry) === before);
      if (!aside) return false;
      if (!existsSync(file)) {
        renameSync(aside, file);
        return true;
      }
      const swap = `${aside}.${process.pid}`;
      renameSync(file, swap);
      renameSync(aside, file);
      renameSync(swap, aside);
      return true;
    } catch {
      return false;
    }
  };
}
