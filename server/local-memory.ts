// Import Memory's offer of the notes other AI tools already keep on this PC.
// Finding them only lists folders and stats files; a note is read only after the user
// taps Import, and saved only when they then tap Add to Memory, the way a paste is.
// Left out on purpose: ~/.claude/CLAUDE.md and Codex's AGENTS.md, which the bots of that
// engine already read (natively, or through account-shared-setup.ts), and any file whose
// name reads like a credential.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { aboutYouSources, factsOf, keyOf } from "./about-you.ts";
import { MEMORY_MAX_LINES } from "./workspace.ts";

/** What one import brings at most, newest note first: the lines every prompt carries. */
export const LOCAL_NOTES_MAX_FACTS = MEMORY_MAX_LINES;
// a note this big is not a memory file, and is never opened
const NOTE_MAX_BYTES = 256 * 1024;
const CREDENTIAL = /auth|cred|key|passw|secret|token/i;

type Note = { source: string; path: string; mtimeMs: number };
export type LocalNotesGroup = { source: string; facts: string[] };
/** The row's line before the tap: which tools left notes, and how many files. */
export type LocalNotesFound = { sources: string[]; notes: number };
/** What the tap brings for review: found counts every fact read, hidden what the password filter held back. */
export type LocalNotesRead = { groups: LocalNotesGroup[]; found: number; hidden: number };
/** Where the notes are and how one is opened; tests hand in a fixture home and a reader they can watch. */
export type NoteFiles = { home: string; read: (path: string) => string };
const thisPc = (): NoteFiles => ({ home: homedir(), read: (path) => readFileSync(path, "utf8") });

/** The notes files on this PC, newest first. Nothing is opened: folder listings and stats only. */
export function localNotes(home = homedir()): Note[] {
  const notes: Note[] = [];
  const list = (path: string) => {
    try { return readdirSync(path); } catch { return []; }
  };
  const add = (source: string, path: string) => {
    if (!/\.md$/i.test(path) || CREDENTIAL.test(basename(path))) return;
    try {
      // lstat: a link could lead anywhere, a credential file included
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (info?.isFile() && info.size > 0 && info.size <= NOTE_MAX_BYTES) notes.push({ source, path, mtimeMs: info.mtimeMs });
    } catch {}
  };
  // Claude Code's auto memory: MEMORY.md and its topic files, one folder per project; Wink's own Claude bots run with it off
  const projects = join(home, ".claude", "projects");
  for (const project of list(projects)) {
    const memory = join(projects, project, "memory");
    for (const name of list(memory)) add("Claude Code", join(memory, name));
  }
  add("Gemini", join(home, ".gemini", "GEMINI.md"));
  return notes.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

// a note is markdown written for a model: its front matter, code and link targets say nothing about the user
const noteText = (raw: string) => raw
  .replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "")
  .replace(/^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1[^\n]*$/gm, "")
  .replace(/\[([^\]\n]*)\]\([^)\n]*\)/g, "$1");

/** On the user's tap: each tool's facts not yet in Import Memory, through the paste's password filter
 * (what it holds back is only counted, in hidden), at most LOCAL_NOTES_MAX_FACTS from the newest notes. */
export function readLocalNotes({ home, read }: NoteFiles = thisPc()): LocalNotesRead {
  const saved = new Map(aboutYouSources().map(({ source, facts }) => [source, new Set(facts.map(keyOf))]));
  const groups = new Map<string, string[]>();
  let found = 0;
  let hidden = 0;
  let taken = 0;
  for (const note of localNotes(home)) {
    if (taken >= LOCAL_NOTES_MAX_FACTS) break;
    let raw: string;
    try {
      raw = read(note.path);
    } catch {
      continue;
    }
    const facts = factsOf(noteText(raw));
    found += facts.facts.length;
    hidden += facts.hidden + facts.flagged.length;
    const seen = saved.get(note.source) ?? new Set<string>();
    saved.set(note.source, seen);
    const group = groups.get(note.source) ?? [];
    for (const fact of facts.facts) {
      const key = keyOf(fact);
      if (!key || seen.has(key) || taken >= LOCAL_NOTES_MAX_FACTS) continue;
      seen.add(key);
      group.push(fact);
      taken++;
    }
    if (group.length) groups.set(note.source, group);
  }
  return { groups: [...groups].map(([source, facts]) => ({ source, facts })), found, hidden };
}

/** Finding them takes no reader: nothing is opened before the tap. */
export function localNotesFound(home = homedir()): LocalNotesFound {
  const notes = localNotes(home);
  return { sources: [...new Set(notes.map((note) => note.source))], notes: notes.length };
}
