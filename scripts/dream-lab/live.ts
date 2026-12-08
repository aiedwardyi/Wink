// Dreaming on a bot's own notes. Only the test bots below are ever written, and only their MEMORY.md and memory/*.md under
// <root>/workspaces/<id>. Every file read is backed up with its sha-256 before any write. Appended lines survive landing and Undo.
import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

import { writeFileAtomic } from "../../server/atomic.ts";
import { appendedLines, appendLines, swapNoteFile } from "../../server/note-file-write.ts";
import { eolOf, journalOf, readTree, sha, size, undoAfterEdit, undoJournal, type Files, type Journal } from "./notes.ts";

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
const startsLine = (text: string) => /^\r?\n/.test(text);
function lineAppend(before: string, after: string): string | undefined {
  const tail = appendedLines(before, after);
  if (!tail || !before || before.endsWith("\n") || startsLine(tail)) return tail;
}
type Carried = { before: string; after: string; length: number };
type Night = { bot: string; at: number; journal: Record<string, { before: string | null; after: string | null; carried?: Carried }> };
type NoteWrite = { path: string; before: string | undefined; after: string | undefined };
type Written = { path: string; after: string | undefined; pin?: string };
// A crash can leave the hard link live before the journal records a carried line.
const notePin = (ws: string, id: string, path: string) => join(ws, `.dream-${sha(`${id}\n${path}`)}.tmp`);

function readNote(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function writeNote({ path, before, after }: NoteWrite, pinPath: string, written: Written[], checkWritten: () => void, carry?: (change: Carried) => void): void {
  if (before === after) return;
  const changed = () => new Error(`changed during the write: ${path}`);
  if (before === undefined) {
    mkdirSync(dirname(path), { recursive: true });
    checkWritten();
    const fd = openSync(path, "wx", 0o600);
    const result = { path, after };
    written.push(result);
    try {
      writeFileSync(fd, after!, { flush: true });
    } catch (error) {
      const partial = readNote(path);
      if (partial !== undefined && after!.startsWith(partial)) result.after = partial;
      throw error;
    } finally {
      closeSync(fd);
    }
    return;
  }
  const write = { path, after, pin: pinPath };
  const swapped = swapNoteFile(path, (current) => lineAppend(before, current) !== undefined, (pin, current) => {
    const pinned = lstatSync(pin, { bigint: true });
    const check = () => {
      checkWritten();
      const target = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (target?.ino !== pinned.ino || target.dev !== pinned.dev) throw changed();
    };
    if (after === undefined) {
      if (current !== before) throw changed();
      check();
      unlinkSync(path);
    } else {
      writeFileAtomic(path, after, { mode: 0o600, rename: (from, to) => {
        check();
        renameSync(from, to);
      } });
    }
    written.push(write);
  }, (_pin, current, late) => {
    const tail = lineAppend(before, late);
    if (tail === undefined || appendedLines(current, late) === undefined || (tail && after === undefined)) throw changed();
    if (tail && after !== undefined) {
      const lead = after && !after.endsWith("\n") && !startsLine(tail) ? "\n" : "";
      const merged = after + lead + tail;
      if (readNote(path) !== after) throw changed();
      carry?.({ before: sha(late), after: sha(merged), length: tail.length });
      try {
        appendLines(path, tail);
        write.after = merged;
      } catch (error) {
        const partial = readNote(path);
        if (partial?.startsWith(after) && merged.startsWith(partial)) write.after = partial;
        throw error;
      }
    }
    return true;
  }, pinPath);
  if (!swapped) throw changed();
}

function putBack({ path, after, pin }: Written): void {
  const now = readNote(path);
  if (pin && now === undefined && after === undefined) {
    linkSync(pin, path);
    return;
  }
  const tail = after !== undefined && now !== undefined ? lineAppend(after, now) : undefined;
  if (tail === undefined) {
    if (pin && now !== undefined && lineAppend(readFileSync(pin, "utf8"), now) !== undefined) return;
    throw new Error(`changed before it could be put back: ${path}`);
  }
  if (pin) {
    if (tail) appendLines(pin, tail);
    if (readNote(path) !== now) throw new Error(`changed before it could be put back: ${path}`);
    renameSync(pin, path);
  } else if (tail) {
    writeFileAtomic(path, tail, { mode: 0o600, rename: (from, to) => {
      if (readNote(path) !== now) throw new Error(`changed before it could be put back: ${path}`);
      renameSync(from, to);
    } });
  } else {
    if (readNote(path) !== now) throw new Error(`changed before it could be put back: ${path}`);
    unlinkSync(path);
  }
}

function writeNotes(ws: string, id: string, changes: NoteWrite[], carry?: (path: string, change: Carried) => void): void {
  const written: Written[] = [];
  const checkWritten = () => {
    if (!carry) return;
    for (const { path, after } of written) {
      const now = readNote(path);
      if (now !== after && (now === undefined || after === undefined || lineAppend(after, now) === undefined)) {
        throw new Error(`changed during the write: ${path}`);
      }
    }
  };
  let settled = false;
  try {
    for (const change of changes) writeNote(change, notePin(ws, id, change.path), written, checkWritten, carry && ((append) => carry(change.path, append)));
    checkWritten();
    settled = true;
  } catch (error) {
    const failures: unknown[] = [];
    for (const result of written.reverse()) {
      try {
        putBack(result);
      } catch (rollback) {
        failures.push(rollback);
      }
    }
    if (failures.length) {
      throw new AggregateError([error, ...failures], `${String(error)}; could not put back every note: ${failures.join(", ")}`);
    }
    settled = true;
    throw error;
  } finally {
    if (settled) {
      for (const { pin } of written) if (pin) rmSync(pin, { force: true });
    }
  }
}

/**
 * Land over the read and carry appended lines forward. Refuse rewrites, missing files or new-path collisions before writing.
 */
export function land(o: { root: string; bot: string; read: Files; after: Files; backup: Backup }): { written: string[]; changed: string[] } {
  if (!(o.bot in LIVE_BOTS)) throw refuseBot(o.bot);
  if (o.backup.bot !== o.bot) throw new Error(`backup of ${o.backup.bot}, not ${o.bot}`);
  const paths = Object.keys(journalOf(o.read, o.after)).sort();
  // DREAM-CHECKS-C c5: a night keeps each file's line endings; a flip (night-3's machines.md CRLF -> LF) is refused.
  const eolFlipped = paths.filter((path) => o.read[path] !== undefined && o.after[path] !== undefined && eolOf(o.read[path]!) !== eolOf(o.after[path]!));
  if (eolFlipped.length) throw new Error(`line endings changed: ${eolFlipped.join(", ")}`);
  const targets = new Map(paths.map((path) => [path, liveFile(o.root, o.bot, path)]));
  const ws = resolve(o.root, "workspaces", o.bot);
  const changed = [...new Set([
    ...Object.entries(o.read).filter(([path, before]) => {
      try {
        const now = readFileSync(join(ws, ...path.split("/")));
        if (!isUtf8(now)) return true;
        const tail = lineAppend(before, now.toString("utf8"));
        return tail === undefined || (tail !== "" && targets.has(path) && o.after[path] === undefined);
      } catch (error) {
        if (["ENOENT", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return true;
        throw error;
      }
    }).map(([path]) => path),
    ...paths.filter((path) => o.read[path] === undefined && lstatSync(targets.get(path)!, { throwIfNoEntry: false })),
  ])].sort();
  if (changed.length) return { written: [], changed };
  const night: Night = { bot: o.bot, at: Date.now(), journal: Object.fromEntries(paths.map((path) => [path, { before: shaOf(o.read[path]), after: shaOf(o.after[path]) }])) };
  for (const path of paths) {
    if (o.after[path] === undefined) continue;
    const to = join(o.backup.dir, "after", ...path.split("/"));
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, o.after[path]!);
  }
  const nightPath = join(o.backup.dir, "night.json");
  const saveNight = () => writeFileAtomic(nightPath, `${JSON.stringify(night, null, 1)}\n`);
  saveNight();
  const order = [...paths].sort((a, b) => Number(a === "MEMORY.md") - Number(b === "MEMORY.md"));
  const names = new Map(paths.map((path) => [targets.get(path)!, path]));
  writeNotes(ws, o.backup.dir, order.map((path) => {
    const before = o.read[path] === undefined ? undefined : readFileSync(join(o.backup.dir, "before", ...path.split("/")), "utf8");
    if (shaOf(before) !== night.journal[path]!.before) throw new Error(`backup of ${path} differs from its record`);
    return { path: targets.get(path)!, before, after: o.after[path] };
  }), (target, append) => {
    night.journal[names.get(target)!]!.carried = append;
    saveNight();
  });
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
  const after: Files = {};
  for (const path of paths) {
    const text = read("after", path);
    if (text !== undefined) after[path] = text;
    if (shaOf(journal[path] ?? undefined) !== night.journal[path]!.before || shaOf(after[path]) !== night.journal[path]!.after) throw new Error(`backup of ${path} differs from its record`);
  }
  const ws = resolve(o.root, "workspaces", o.bot);
  const now = readTree(ws);
  const held: string[] = [];
  const active: string[] = [];
  const since: string[] = [];
  for (const path of paths) {
    const entry = night.journal[path]!;
    const present = shaOf(now[path]);
    const pin = notePin(ws, backup.dir, targets.get(path)!);
    const pinned = readNote(pin);
    if (pinned !== undefined) held.push(pin);
    if (present === entry.before || present === entry.carried?.before || (pinned !== undefined && now[path] === pinned)) {
      delete journal[path];
      continue;
    }
    active.push(path);
    if (present !== entry.after && present !== entry.carried?.after) since.push(path);
    else if (pinned !== undefined) journal[path] = pinned;
    else if (entry.carried && present === entry.carried.after) journal[path] = journal[path]! + now[path]!.slice(-entry.carried.length);
  }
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
  writeNotes(ws, randomUUID(), active.map((path) => ({ path: targets.get(path)!, before: now[path], after: out[path] })));
  for (const pin of held) rmSync(pin, { force: true });
  const back = readTree(ws);
  const exact = backup.files.every((each) => shaOf(back[each.path]) === each.sha256) && paths.every((path) => shaOf(back[path]) === night.journal[path]!.before);
  return { restored: active, exact };
}
