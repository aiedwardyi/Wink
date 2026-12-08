// Dreaming on a bot's own notes. Only the test bots below are ever written, and only their MEMORY.md and memory/*.md under
// <root>/workspaces/<id>. Every file read is backed up with its sha-256 before any write; a file that changed since the read stops
// the bot's whole write; Undo puts the backup's bytes back, keeping lines the bot added since (the lab journal's undoAfterEdit).
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

import { journalOf, readTree, sha, size, undoAfterEdit, undoJournal, type Files, type Journal } from "./notes.ts";

export const LIVE_BOTS: Readonly<Record<string, string>> = {
  "61902933-8564-4a3a-9128-fe3a125fea68": "Wink",
  "bfb40619-226a-4ba3-b387-3d41d7d31549": "Pokkey",
};
const refuseBot = (bot: string) => new Error(`refusing bot ${bot}: dreaming live is only for ${Object.values(LIVE_BOTS).join(" and ")}`);

export function liveBots(ids: readonly string[]): string[] {
  for (const id of ids) if (!(id in LIVE_BOTS)) throw refuseBot(id);
  return [...ids];
}

const NOTE_PATH = /^(?:MEMORY\.md|memory\/(?:[^/\\]+\/)*[^/\\]+\.md)$/;
/** The full path of one of a test bot's note files; anything else throws. */
export function liveFile(root: string, bot: string, path: string): string {
  if (!(bot in LIVE_BOTS)) throw refuseBot(bot);
  const dir = resolve(root, "workspaces", bot);
  const full = resolve(dir, ...path.split("/"));
  if (!NOTE_PATH.test(path) || path.split("/").some((part) => part === "." || part === "..") || !full.toLowerCase().startsWith(dir.toLowerCase() + sep)) {
    throw new Error(`refusing to write ${path}: only MEMORY.md and memory/*.md of ${LIVE_BOTS[bot]}`);
  }
  return full;
}

export type Backup = { dir: string; bot: string; root: string; at: number; files: Array<{ path: string; bytes: number; sha256: string }> };

/** Every file of the read, byte for byte, in a new folder outside the root, with its sha-256 checked on the copy. */
export function backUp(dir: string, o: { root: string; bot: string; files: Files }): Backup {
  const full = resolve(dir);
  if (full.toLowerCase().startsWith(resolve(o.root).toLowerCase() + sep)) throw new Error(`a backup inside the notes root: ${dir}`);
  if (existsSync(full)) throw new Error(`backup folder already exists: ${dir}`);
  const files = Object.entries(o.files).map(([path, text]) => ({ path, bytes: size(text), sha256: sha(text) }));
  for (const [path, text] of Object.entries(o.files)) {
    const to = join(full, "before", ...path.split("/"));
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, text);
    if (sha(readFileSync(to, "utf8")) !== sha(text)) throw new Error(`backup copy of ${path} differs`);
  }
  const backup: Backup = { dir: full, bot: o.bot, root: resolve(o.root), at: Date.now(), files };
  writeFileSync(join(full, "backup.json"), `${JSON.stringify(backup, null, 1)}\n`);
  return backup;
}

const shaOf = (text: string | undefined) => (text === undefined ? null : sha(text));
type Night = { bot: string; at: number; journal: Record<string, { before: string | null; after: string | null }> };

/**
 * The night's notes written over the read, when no file of the read (or one the night creates) changed since: otherwise nothing is
 * written and the changed paths come back. The night's own text is kept beside the backup for Undo.
 */
export function land(o: { root: string; bot: string; read: Files; after: Files; backup: Backup }): { written: string[]; changed: string[] } {
  if (!(o.bot in LIVE_BOTS)) throw refuseBot(o.bot);
  if (o.backup.bot !== o.bot) throw new Error(`backup of ${o.backup.bot}, not ${o.bot}`);
  const paths = Object.keys(journalOf(o.read, o.after)).sort();
  const targets = new Map(paths.map((path) => [path, liveFile(o.root, o.bot, path)]));
  const now = readTree(resolve(o.root, "workspaces", o.bot));
  const changed = [...new Set([
    ...Object.keys(o.read).filter((path) => shaOf(now[path]) !== sha(o.read[path]!)),
    ...paths.filter((path) => o.read[path] === undefined && now[path] !== undefined),
  ])].sort();
  if (changed.length) return { written: [], changed };
  const night: Night = { bot: o.bot, at: Date.now(), journal: Object.fromEntries(paths.map((path) => [path, { before: shaOf(o.read[path]), after: shaOf(o.after[path]) }])) };
  for (const path of paths) {
    if (o.after[path] === undefined) continue;
    const to = join(o.backup.dir, "after", ...path.split("/"));
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, o.after[path]!);
  }
  writeFileSync(join(o.backup.dir, "night.json"), `${JSON.stringify(night, null, 1)}\n`);
  for (const path of paths) {
    const to = targets.get(path)!;
    if (o.after[path] === undefined) rmSync(to, { force: true });
    else {
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, o.after[path]!);
    }
  }
  const wrote = readTree(resolve(o.root, "workspaces", o.bot));
  const off = paths.filter((path) => shaOf(wrote[path]) !== shaOf(o.after[path]));
  if (off.length) throw new Error(`written notes differ from the night: ${off.join(", ")}`);
  return { written: paths, changed: [] };
}

/** The backup folder of one bot's night, by its stamp. */
export function findNight(backups: string, bot: string, stamp: string): string {
  const hits = existsSync(backups) ? readdirSync(backups).filter((name) => name.startsWith("backup-") && name.endsWith(`-${stamp}`)).map((name) => join(backups, name))
    .filter((dir) => existsSync(join(dir, "backup.json")) && JSON.parse(readFileSync(join(dir, "backup.json"), "utf8")).bot === bot) : [];
  if (hits.length !== 1) throw new Error(`${hits.length} backups of ${bot} for night ${stamp} in ${backups}`);
  return hits[0]!;
}

/**
 * The night taken back: files the bot left alone since get the backup's exact bytes; a MEMORY.md the bot added to since gets the
 * night's edits reversed and keeps the later lines. A side file the night wrote and the bot changed since, a night edit that no
 * longer matches, or a file that changes during the Undo: nothing is written.
 */
export function undo(o: { root: string; bot: string; dir: string }): { restored: string[]; exact: boolean; refused?: string } {
  const backup = JSON.parse(readFileSync(join(o.dir, "backup.json"), "utf8")) as Backup;
  if (backup.bot !== o.bot) throw new Error(`backup of ${backup.bot}, not ${o.bot}`);
  if (!existsSync(join(o.dir, "night.json"))) return { restored: [], exact: false, refused: "this night wrote nothing" };
  const night = JSON.parse(readFileSync(join(o.dir, "night.json"), "utf8")) as Night;
  const paths = Object.keys(night.journal).sort();
  const targets = new Map(paths.map((path) => [path, liveFile(o.root, o.bot, path)]));
  const read = (sub: string, path: string) => (existsSync(join(o.dir, sub, ...path.split("/"))) ? readFileSync(join(o.dir, sub, ...path.split("/")), "utf8") : undefined);
  const journal: Journal = Object.fromEntries(paths.map((path) => [path, read("before", path) ?? null]));
  const after: Files = Object.fromEntries(paths.flatMap((path) => (read("after", path) === undefined ? [] : [[path, read("after", path)!]])));
  for (const path of paths) {
    if (shaOf(journal[path] ?? undefined) !== night.journal[path]!.before || shaOf(after[path]) !== night.journal[path]!.after) throw new Error(`backup of ${path} differs from its record`);
  }
  const ws = resolve(o.root, "workspaces", o.bot);
  const now = readTree(ws);
  const since = paths.filter((path) => shaOf(now[path]) !== night.journal[path]!.after);
  const sideSince = since.filter((path) => path !== "MEMORY.md" || now[path] === undefined || journal[path] === null);
  if (sideSince.length) return { restored: [], exact: false, refused: `changed since the night: ${sideSince.join(", ")}` };
  let out: Files;
  if (!since.length) out = undoJournal(now, journal);
  else {
    const undone = undoAfterEdit(now, after, journal);
    if (undone.missed) return { restored: [], exact: false, refused: `MEMORY.md: ${undone.missed} of the night's edits no longer match the file` };
    out = undone.files;
  }
  const again = readTree(ws);
  const moving = paths.filter((path) => shaOf(again[path]) !== shaOf(now[path]));
  if (moving.length) return { restored: [], exact: false, refused: `changed during the Undo: ${moving.join(", ")}` };
  for (const path of paths) {
    const to = targets.get(path)!;
    if (out[path] === undefined) rmSync(to, { force: true });
    else {
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, out[path]!);
    }
  }
  const back = readTree(ws);
  const exact = backup.files.every((each) => shaOf(back[each.path]) === each.sha256) && paths.every((path) => shaOf(back[path]) === shaOf(journal[path] ?? undefined));
  return { restored: paths, exact };
}
