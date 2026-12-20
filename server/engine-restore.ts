// A Windows installer renames the running launcher aside and copies the new one in. Stopped mid-copy,
// it leaves the working launcher under the aside name and a broken file in its place; a copy kept
// beside it covers an installer that overwrites the launcher in place instead.
import { randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync } from "node:fs";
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

const noteSchema = z.object({
  kind: z.string().optional(), cli: z.string(), file: z.string(),
  before: z.string(), target: z.string().optional(),
  backup: z.object({ path: z.string(), identity: z.string() }).optional(),
});
type LauncherNote = z.infer<typeof noteSchema>;
type Original = Pick<LauncherNote, "before" | "target">;
const notesDir = (dir: string) => join(dir, "engine-restore");

const identity = (file: string): Original | null => {
  try {
    const stat = lstatSync(file);
    const before = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    if (stat.isSymbolicLink()) return { before, target: readlinkSync(file) };
    return stat.isFile() ? { before } : null;
  } catch {
    return null;
  }
};

function matches(file: string, before: string) {
  const current = identity(file);
  return current?.before === before && !current.target;
}

function kept(file: string | null, original: Original | null, note?: string, backup?: LauncherNote["backup"]): KeptLauncher {
  const ownsBackup = () => backup && file && !original?.target && dirname(backup.path) === dirname(file)
    && backup.path.startsWith(`${file}.wink-kept.`) && matches(backup.path, backup.identity);
  return {
    restore: () => {
      if (!file || !original) return false;
      const { before, target } = original;
      if (target ? identity(file)?.target === target : matches(file, before)) return false;
      const dir = dirname(file);
      const name = basename(file).toLowerCase();
      try {
        if (target) {
          if (!existsSync(resolve(dir, target))) return false;
          const link = `${file}.${randomUUID()}`;
          symlinkSync(target, link, "file");
          try {
            renameSync(link, file);
          } catch {
            rmSync(link, { force: true });
            return false;
          }
          return true;
        }
        const aside = readdirSync(dir).map((entry) => join(dir, entry))
          .find((entry) => entry !== file && basename(entry).toLowerCase().startsWith(name)
            && !basename(entry).toLowerCase().startsWith(`${name}.wink-kept`) && matches(entry, before));
        if (!aside) {
          if (!backup || !ownsBackup()) return false;
          // Replace the directory entry even if the installer left a link here.
          renameSync(backup.path, file);
          return true;
        }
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
      if (backup && ownsBackup()) rmSync(backup.path, { force: true });
    },
  };
}

/** Notes the launcher before an install, and saves the note under dir so a restart can still put it back. */
export function keepLauncher(file: string | null, saved?: { dir: string; kind: string; cli: string }): KeptLauncher {
  const original = file ? identity(file) : null;
  const note = saved && join(notesDir(saved.dir), `${saved.kind}.json`);
  let backup: LauncherNote["backup"];
  if (file && original && !original.target) {
    const path = `${file}.wink-kept.${randomUUID()}`;
    try {
      copyFileSync(file, path, constants.COPYFILE_EXCL);
      const copy = identity(path);
      if (copy && !copy.target) backup = { path, identity: copy.before };
    } catch { /* the renamed-aside copy still covers this run */ }
  }
  if (note && file && original) {
    try {
      mkdirSync(dirname(note), { recursive: true });
      writeFileAtomic(note, JSON.stringify({ kind: saved.kind, cli: saved.cli, file, ...original, backup }));
    } catch { /* the in-memory note still covers this run */ }
  }
  return kept(file, original, note, backup);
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
        return [{ kind: note.kind ?? basename(name, ".json"), cli: note.cli, kept: kept(note.file, note, path, note.backup) }];
      }
    } catch { /* unreadable: dropped below */ }
    rmSync(path, { force: true });
    return [];
  });
}
