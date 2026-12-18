// A Windows installer renames the running launcher aside and copies the new one in. Stopped mid-copy,
// it leaves the working launcher under the aside name and a broken file in its place.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import { augmentedPath } from "./env-path.ts";

export interface KeptLauncher {
  /** Puts the noted launcher back when the install left it replaced. */
  restore(): boolean;
  /** Drops the saved note once the update is settled. */
  settle(): void;
}

const noteSchema = z.object({ kind: z.string().optional(), cli: z.string(), file: z.string(), before: z.string() });
const notesDir = (dir: string) => join(dir, "engine-restore");

const identity = (file: string) => {
  try {
    const stat = statSync(file);
    return stat.isFile() ? `${stat.ino}:${stat.size}:${stat.mtimeMs}` : null;
  } catch {
    return null;
  }
};

function kept(file: string | null, before: string | null, note?: string): KeptLauncher {
  return {
    restore: () => {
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
    },
    settle: () => {
      if (note) rmSync(note, { force: true });
    },
  };
}

/** Notes the launcher before an install, and saves the note under dir so a restart can still put it back. */
export function keepLauncher(file: string | null, saved?: { dir: string; kind: string; cli: string }): KeptLauncher {
  const before = file && identity(file);
  const note = saved && join(notesDir(saved.dir), `${saved.kind}.json`);
  if (note && file && before) {
    try {
      mkdirSync(dirname(note), { recursive: true });
      writeFileAtomic(note, JSON.stringify({ kind: saved.kind, cli: saved.cli, file, before }));
    } catch { /* the in-memory note still covers this run */ }
  }
  return kept(file, before || null, note);
}

/** The notes an update left when Wink stopped during it. A note outside the folders Wink searches for AIs is dropped. */
export function keptLaunchers(dir: string): { kind: string; cli: string; kept: KeptLauncher }[] {
  const folder = (path: string) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
  const searched = new Set(augmentedPath().split(delimiter).filter(Boolean).map(folder));
  let names: string[];
  try {
    names = readdirSync(notesDir(dir)).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const path = join(notesDir(dir), name);
    try {
      const note = noteSchema.parse(JSON.parse(readFileSync(path, "utf8")));
      if (existsSync(dirname(note.file)) && searched.has(folder(dirname(note.file)))) {
        return [{ kind: note.kind ?? basename(name, ".json"), cli: note.cli, kept: kept(note.file, note.before, path) }];
      }
    } catch { /* unreadable: dropped below */ }
    rmSync(path, { force: true });
    return [];
  });
}
