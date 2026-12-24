// The rows Auto Notes said it saved, in MEMORY.md or in the overflow file beside it. A program that opened the file before one was
// added and saves it whole takes the newest ones out without having shown them, so what it wiped is set aside for the bot. The bot's own
// tools count as such a program: nothing says which version of the file it had read. A save that saw them (Settings, sync, the tidy) took them out on purpose.
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";

// each file, and where the rows that went to it are kept
const NOTED = { "MEMORY.md": ".noted.json", "memory/auto-notes-overflow.md": ".noted-overflow.json" };
export type NotedFile = keyof typeof NOTED;
export const isNotedFile = (file: string): file is NotedFile => Object.hasOwn(NOTED, file);
// a night moves rows there on purpose
const DREAMED_FILE = "memory/dreamed.md";
const KEPT_ROWS = 200;
const rowsSchema = z.array(z.string());
const pathOf = (workspace: string, file: NotedFile) => join(workspace, "memory", NOTED[file]);

function rowsOf(workspace: string, file: NotedFile): string[] {
  try {
    return rowsSchema.parse(JSON.parse(readFileSync(pathOf(workspace, file), "utf8")));
  } catch {
    return [];
  }
}

function keep(workspace: string, file: NotedFile, rows: string[]): void {
  if (rows.length) writeFileAtomic(pathOf(workspace, file), JSON.stringify(rows.slice(-KEPT_ROWS)), { mode: 0o600 });
  else rmSync(pathOf(workspace, file), { force: true });
}

// null while the file is missing, empty (a save in place can be half way) or cannot be read
function linesOf(workspace: string, file: string): Set<string> | null {
  try {
    const raw = readFileSync(join(workspace, file), "utf8");
    return raw.trim() ? new Set(raw.split(/\r?\n/)) : null;
  } catch {
    return null;
  }
}

/** Sets the newest noted rows aside, once, when a save that never saw them took them out of either file; they are not put back, since they may be gone on purpose. */
export function parkWiped(workspace: string): void {
  for (const file of Object.keys(NOTED)) if (isNotedFile(file)) parkWipedFrom(workspace, file);
}

function parkWipedFrom(workspace: string, file: NotedFile): void {
  const noted = rowsOf(workspace, file);
  const there = noted.length ? linesOf(workspace, file) : null;
  if (!there || noted.every((row) => there.has(row))) return;
  const archived = linesOf(workspace, DREAMED_FILE);
  const rows = noted.filter((row) => there.has(row) || !archived?.has(row));
  // an older copy lacks every row since it was read; a row gone from between others was taken out by hand
  let from = rows.length;
  while (from && !there.has(rows[from - 1]!)) from--;
  const wiped = rows.slice(from);
  if (wiped.length) {
    const text = `<!-- Auto Notes rows that another program's save took out of ${file}; the newest is the last -->\n${wiped.join("\n")}\n`;
    writeFileAtomic(join(workspace, "memory", `${basename(file, ".md")}.conflict-${createHash("sha256").update(text).digest("hex").slice(0, 8)}.md`), text, { mode: 0o600 });
  }
  const kept = rows.slice(0, from).filter((row) => there.has(row));
  if (kept.length !== noted.length) keep(workspace, file, kept);
}

/** Rows Auto Notes just read back from `file`. */
export function rememberNoted(workspace: string, rows: string[], file: NotedFile = "MEMORY.md"): void {
  parkWiped(workspace);
  keep(workspace, file, [...rowsOf(workspace, file), ...rows]);
}

/** After a save that saw the whole file: rows it left out are gone on purpose. */
export function settleNoted(workspace: string, file: NotedFile = "MEMORY.md"): void {
  const rows = rowsOf(workspace, file);
  if (!rows.length) return;
  const there = linesOf(workspace, file);
  const kept = rows.filter((row) => there?.has(row));
  if (kept.length !== rows.length) keep(workspace, file, kept);
}
