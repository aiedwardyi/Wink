// Import Memory's offer of the notes other AI tools already keep on this PC.
// Finding them only lists folders and stats files; a note is read only after the user
// taps Import, and saved only when they then tap Add to Memory, the way a paste is.
// Only Claude Code's auto memory is offered: Wink's Claude bots run with it off, so it is new to them.
// Left out on purpose, because the bots of that engine already read them: ~/.claude/CLAUDE.md
// (natively, or through account-shared-setup.ts), Codex's AGENTS.md, and ~/.gemini/GEMINI.md, which
// agy loads as its global rules on every Gemini turn (drivers/antigravity.ts runs turns with the user's
// own home). Also left out: any file whose name reads like a credential, and anything that is not a
// plain file with one name in a real folder, so a link cannot lead a read anywhere else.
import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { aboutYouSources, factsOf, importDeclined, keyOf, localNotesSeen, saveLocalNotesSeen } from "./about-you.ts";
import { MEMORY_MAX_LINES } from "./workspace.ts";

/** What the notes bring at most, over every import from one tool: the lines every prompt carries. */
export const LOCAL_NOTES_MAX_FACTS = MEMORY_MAX_LINES;
// a note this big is not a memory file, and is never opened
const NOTE_MAX_BYTES = 256 * 1024;
const CREDENTIAL = /auth|cred|key|passw|secret|token/i;

// stamp: the file's path, change time and size, so a note edited since it was imported reads as new without opening it
type Note = { source: string; path: string; mtimeMs: number; dev: bigint; ino: bigint; stamp: string };
export type LocalNotesGroup = { source: string; facts: string[] };
/** The row's line before the tap: which tools left notes not yet imported, and how many files. */
export type LocalNotesFound = { sources: string[]; notes: number };
/** What the tap brings for review: found counts every fact read, hidden what the password filter held back,
 * left the new facts past what one tool may bring, seen the stamps of the notes read, sent back once they are saved. */
export type LocalNotesRead = { groups: LocalNotesGroup[]; found: number; hidden: number; left: number; seen: string[] };

const lstat = (path: string): BigIntStats | undefined => {
  try {
    return lstatSync(path, { bigint: true, throwIfNoEntry: false });
  } catch {
    return undefined;
  }
};
// a folder itself, not a link or junction to one somewhere else
const realDir = (path: string) => lstat(path)?.isDirectory() === true;
// a file with one name: a link, or a second name for a file such as .credentials.json, is not a note
const plainNote = (info: BigIntStats) => info.isFile() && info.nlink === 1n && info.size > 0n && info.size <= BigInt(NOTE_MAX_BYTES);

/** The notes files on this PC, newest first. Nothing is opened: folder listings and stats only. */
export function localNotes(home = homedir()): Note[] {
  const notes: Note[] = [];
  const list = (path: string) => {
    if (!realDir(path)) return [];
    try { return readdirSync(path); } catch { return []; }
  };
  const add = (source: string, path: string) => {
    if (!/\.md$/i.test(path) || CREDENTIAL.test(basename(path))) return;
    const info = lstat(path);
    if (info && plainNote(info)) {
      const stamp = createHash("sha256").update(`${path}\0${info.mtimeNs}\0${info.size}`).digest("hex").slice(0, 32);
      notes.push({ source, path, mtimeMs: Number(info.mtimeMs), dev: info.dev, ino: info.ino, stamp });
    }
  };
  // Claude Code's auto memory: MEMORY.md and its topic files, one folder per project
  const projects = join(home, ".claude", "projects");
  for (const project of list(projects)) {
    const memory = join(projects, project, "memory");
    if (realDir(join(projects, project))) for (const name of list(memory)) add("Claude Code", join(memory, name));
  }
  return notes.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

// a byte that no note's text holds: what reads as one is a file in another encoding, or not text
const NOT_TEXT = /[\0-\x08\x0E-\x1F\x7F]/;

/** A note's text: UTF-8 (with or without a BOM) or UTF-16 with a BOM. Anything else is null and never offered,
 * since read as UTF-8 it would slip lines past the password filter. */
export function decodeNote(bytes: Uint8Array): string | null {
  const decode = (encoding: "utf-8" | "utf-16le", body: Uint8Array) => new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(body);
  let text: string;
  try {
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) text = decode("utf-8", bytes.subarray(3));
    else if (bytes[0] === 0xff && bytes[1] === 0xfe) text = decode("utf-16le", bytes.subarray(2));
    else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      if (bytes.length % 2) return null;
      text = decode("utf-16le", Buffer.from(bytes.subarray(2)).swap16());
    } else text = decode("utf-8", bytes);
  } catch {
    return null;
  }
  return NOT_TEXT.test(text) ? null : text;
}

// opens the file listed, and only it: one swapped for a link or another file since is left unread
function readNote(note: Note): string | null {
  let fd: number;
  try {
    fd = openSync(note.path, "r");
  } catch {
    return null;
  }
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!plainNote(info) || info.dev !== note.dev || info.ino !== note.ino) return null;
    const bytes = Buffer.alloc(Number(info.size));
    let at = 0;
    for (let got = 1; got && at < bytes.length; at += got) got = readSync(fd, bytes, at, bytes.length - at, at);
    return decodeNote(bytes.subarray(0, at));
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

// a note is markdown written for a model: its front matter, code and link targets say nothing about the user
const noteText = (raw: string) => raw
  .replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "")
  .replace(/^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1[^\n]*$/gm, "")
  .replace(/\[([^\]\n]*)\]\([^)\n]*\)/g, "$1");

/** On the user's tap: each tool's facts not yet in Import Memory, through the paste's password filter
 * (what it holds back is only counted, in hidden), newest notes first. A tool brings at most
 * LOCAL_NOTES_MAX_FACTS over every import, counting what it already saved, so tapping again never adds
 * past that; what is left over is counted in left. */
export function readLocalNotes(home = homedir()): LocalNotesRead {
  const saved = new Map(aboutYouSources().map(({ source, facts }) => [source, facts]));
  const seen = new Map<string, Set<string>>();
  const room = new Map<string, number>();
  const groups = new Map<string, string[]>();
  let found = 0;
  let hidden = 0;
  let left = 0;
  const notes = localNotes(home);
  for (const note of notes) {
    const text = readNote(note);
    if (text === null) continue;
    const facts = factsOf(noteText(text));
    found += facts.facts.length;
    hidden += facts.hidden + facts.flagged.length;
    const keys = seen.get(note.source) ?? new Set((saved.get(note.source) ?? []).map(keyOf));
    seen.set(note.source, keys);
    let space = room.get(note.source) ?? LOCAL_NOTES_MAX_FACTS - (saved.get(note.source)?.length ?? 0);
    const group = groups.get(note.source) ?? [];
    for (const fact of facts.facts) {
      const key = keyOf(fact);
      if (!key || keys.has(key)) continue;
      keys.add(key);
      if (space > 0) {
        group.push(fact);
        space--;
      } else left++;
    }
    room.set(note.source, space);
    if (group.length) groups.set(note.source, group);
  }
  const stamps = notes.map(({ stamp }) => stamp);
  if (!groups.size) recordSeen(notes, new Set(stamps));
  return { groups: [...groups].map(([source, facts]) => ({ source, facts })), found, hidden, left, seen: stamps };
}

// each tool's record is replaced by its notes as they are now, so one changed since the tap stays new
function recordSeen(notes: Note[], stamps: Set<string>) {
  const seen = localNotesSeen();
  for (const source of new Set(notes.map((note) => note.source))) {
    seen[source] = notes.filter((note) => note.source === source && stamps.has(note.stamp)).map(({ stamp }) => stamp);
  }
  saveLocalNotesSeen(seen);
}

/** After Add to Memory: the notes the tap read (its seen) count as imported. Stats only, like finding them. */
export function markLocalNotesSeen(seen: string[], home = homedir()): LocalNotesFound {
  recordSeen(localNotes(home), new Set(seen));
  return localNotesFound(home);
}

/** Finding them opens nothing before the tap; a note already imported, and not changed since, is not offered,
 * nor any note of a tool whose saved lines already fill what it may bring, since the tap could add none.
 * Once the user dismissed the import offer, nothing is offered on this PC again. */
export function localNotesFound(home = homedir()): LocalNotesFound {
  if (importDeclined()) return { sources: [], notes: 0 };
  const seen = localNotesSeen();
  const full = new Set(aboutYouSources().filter(({ facts }) => facts.length >= LOCAL_NOTES_MAX_FACTS).map(({ source }) => source));
  const notes = localNotes(home).filter(({ source, stamp }) => !full.has(source) && !seen[source]?.includes(stamp));
  return { sources: [...new Set(notes.map((note) => note.source))], notes: notes.length };
}
