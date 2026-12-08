// Note-file helpers for the dream lab: copies, line parsing, the rule test, atoms, diffs and an exact Undo journal.
// Nothing here imports a server module, so tests can load it before any data dir is set.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

export const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
export const size = (text: string) => Buffer.byteLength(text, "utf8");
export function eolOf(text: string): "\r\n" | "\n" {
  const crlf = text.match(/\r\n/g)?.length ?? 0;
  const total = text.match(/\n/g)?.length ?? 0;
  return crlf * 2 > total ? "\r\n" : "\n";
}

export const splitLines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
export const lineEnding = (line: string) => line.endsWith("\r\n") ? "\r\n" : line.endsWith("\n") ? "\n" : "";
const lineBody = (line: string) => line.replace(/\r?\n$/, "");
/** "MEMORY.md", "memory/a.md", "memory/sub/b.md" -> text */
export type Files = Record<string, string>;

let live: string[] = [];
/** Every write below refuses these folders: the live notes and messages are read, never written. */
export function guardLive(...roots: string[]) {
  live = roots.map((root) => resolve(root).toLowerCase());
}
export function safeWrite(path: string, text: string) {
  const full = resolve(path).toLowerCase();
  if (live.some((root) => full === root || full.startsWith(root + sep))) throw new Error(`refusing to write under a live folder: ${path}`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
export function safeRemove(path: string) {
  const full = resolve(path).toLowerCase();
  if (live.some((root) => full === root || full.startsWith(root + sep))) throw new Error(`refusing to remove under a live folder: ${path}`);
  rmSync(path, { recursive: true, force: true });
}

/** MEMORY.md and every file under memory/, as recall and sync see them. */
export function readTree(dir: string): Files {
  const files: Files = {};
  if (existsSync(join(dir, "MEMORY.md"))) files["MEMORY.md"] = readFileSync(join(dir, "MEMORY.md"), "utf8");
  const walk = (rel: string) => {
    const full = join(dir, ...rel.split("/"));
    if (!existsSync(full)) return;
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      const path = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() || statSync(join(full, entry.name)).isFile()) files[path] = readFileSync(join(full, entry.name), "utf8");
    }
  };
  walk("memory");
  return files;
}
export function writeTree(dir: string, files: Files) {
  safeRemove(dir);
  mkdirSync(dir, { recursive: true });
  for (const [path, text] of Object.entries(files)) safeWrite(join(dir, ...path.split("/")), text);
}
export const treeBytes = (files: Files) => Object.values(files).reduce((sum, text) => sum + size(text), 0);
export const treeSha = (files: Files) => sha(JSON.stringify(Object.keys(files).sort().map((path) => [path, sha(files[path]!)])));

// ---- lines ----------------------------------------------------------------------------------------
const HEADING = /^(#{1,6})\s/;
const FENCE_MARK = /^\s*(`{3,}|~{3,})(.*?)\r?$/;
export type Line = { at: number; text: string; plain: string; headings: string[]; kind: "heading" | "blank" | "note" | "more" | "code" };
/** Every line with the headings above it; "note" is a top-level line, "more" an indented line under one. */
export function parseLines(raw: string): Line[] {
  const out: Line[] = [];
  const headings: string[] = [];
  let fence = "";
  raw.split("\n").forEach((text, at) => {
    const plain = text.replace(/\r$/, "");
    const mark = FENCE_MARK.exec(plain);
    if (mark && !fence) {
      fence = mark[1]!;
      return out.push({ at, text, plain, headings: [...headings], kind: "code" });
    }
    if (fence) {
      if (mark && mark[1]![0] === fence[0] && mark[1]!.length >= fence.length && !mark[2]!.trim()) fence = "";
      return out.push({ at, text, plain, headings: [...headings], kind: "code" });
    }
    const heading = HEADING.exec(plain);
    if (heading) {
      headings.length = heading[1]!.length - 1;
      headings.push(plain.trimEnd());
      return out.push({ at, text, plain, headings: [...headings], kind: "heading" });
    }
    if (!plain.trim()) return out.push({ at, text, plain, headings: [...headings], kind: "blank" });
    out.push({ at, text, plain, headings: [...headings], kind: /^\s/.test(plain) ? "more" : "note" });
  });
  return out;
}
/** Top-level notes with their indented lines: [first, end). */
export function noteUnits(raw: string): Array<{ at: number; end: number; text: string; headings: string[] }> {
  const lines = parseLines(raw);
  const units: Array<{ at: number; end: number; text: string; headings: string[] }> = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.kind !== "note") continue;
    let end = i + 1;
    while (end < lines.length && lines[end]!.kind === "more") end++;
    units.push({ at: i, end, text: lines.slice(i, end).map((line) => line.plain).join("\n"), headings: lines[i]!.headings });
  }
  return units;
}

// ---- rules ----------------------------------------------------------------------------------------
// the shipped keep rule for headings (server/memory-file.ts KEPT_SECTION), and the review's rule words (DREAM-REVIEW-OPUS/FABLE)
export const KEPT_SECTION = /\b(?:pin(?:ned|s)?|rules?|decisions?|goals?|lessons?|corrections?)\b/i;
export const RULE_WORDS = /\b(?:never|always|must|don['’]?t|do not|ask (?:\w+ )?(?:first|before)|without asking|permission|not allowed|allowed to|approval|prefers?|preference)\b/i;
const RULE_CAPS = /\b(?:NEVER|ALWAYS|MUST|ONLY|DON['’]?T|NO)\b/;
/** A rule, permission or preference: a note under a kept heading, or one worded like a rule. A false hit only keeps a note where it is. */
export const isRule = (text: string, headings: readonly string[]) => headings.slice(1).some((heading) => KEPT_SECTION.test(heading)) || RULE_WORDS.test(text) || RULE_CAPS.test(text);
export const isPointer = (text: string) => /\bmemory[\\/][^\s)]+\.md\b/i.test(text);
export const SAYS_WHEN = /\b(?:when|whenever|before|after|if|while|during)\b/i;
export const staysLoaded = (text: string, headings: readonly string[]) => isRule(text, headings) || (!isPointer(text) && SAYS_WHEN.test(text));

/** Rules and action triggers missing from the rendered memory after an edit. */
export function rulesLeft(before: string, after: string, loaded: (raw: string) => string): { rules: number; missing: string[] } {
  const was = new Set(loaded(before).split("\n").map((line) => line.replace(/\r$/, "").trimEnd()));
  const now = new Set(loaded(after).split("\n").map((line) => line.replace(/\r$/, "").trimEnd()));
  const rules = parseLines(before).filter((line) => (line.kind === "note" || line.kind === "more") && was.has(line.plain.trimEnd()) && staysLoaded(line.plain, line.headings));
  return { rules: rules.length, missing: rules.filter((line) => !now.has(line.plain.trimEnd())).map((line) => sha(line.plain.trimEnd()).slice(0, 8)) };
}

// ---- atoms ----------------------------------------------------------------------------------------
const STRENGTH = /\b(?:never|always|must|only|not|no|don['’]?t|do not|without)\b/gi;
/** The parts a rewrite must keep: numbers, dates, paths and links, names with capitals or digits, quoted text and strength words. */
export function atoms(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/https?:\/\/\S+|[\w.-]*[\\/][\w./\\-]+|\d[\d,.:/-]*\d|\d/g)) found.add(match[0].replace(/[.,;:)]+$/, "").toLowerCase());
  for (const match of text.matchAll(/"[^"]{2,80}"|“[^”]{2,80}”/g)) found.add(match[0].slice(1, -1).toLowerCase());
  for (const word of text.split(/[\s,;()[\]]+/)) {
    const bare = word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (bare.length >= 2 && (/\p{Lu}.*\p{Lu}|\p{L}\p{N}|\p{N}\p{L}/u.test(bare) || /^\p{Lu}/u.test(bare) && bare.length >= 3)) found.add(bare.toLowerCase());
  }
  for (const match of text.matchAll(STRENGTH)) found.add(match[0].toLowerCase().replace("’", "'"));
  return [...found];
}
const squash = (text: string) => text.toLowerCase().replace("’", "'");
export const keepsAtoms = (from: string, to: string) => atoms(from).filter((atom) => !squash(to).includes(atom));
export const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'’_.-]*/gu) ?? [];
/** True when every word of `part` appears in `whole` in the same order: only words were taken out (a full stop a cut puts after a word is no new word). */
export function subsequence(part: string, whole: string): boolean {
  const bare = (word: string) => word.replace(/[.-]+$/, "");
  const have = words(whole).map(bare);
  let at = 0;
  for (const word of words(part).map(bare)) {
    while (at < have.length && have[at] !== word) at++;
    if (at++ >= have.length) return false;
  }
  return true;
}

// ---- diffs and Undo --------------------------------------------------------------------------------
/** Lines of MEMORY.md that left and that arrived, counted as a multiset. */
export function lineDiff(before: string, after: string): { removed: number; added: number } {
  const count = new Map<string, number>();
  for (const line of before.split("\n")) count.set(line, (count.get(line) ?? 0) + 1);
  let added = 0;
  for (const line of after.split("\n")) {
    const left = count.get(line) ?? 0;
    if (left > 0) count.set(line, left - 1);
    else added++;
  }
  return { removed: [...count.values()].reduce((sum, n) => sum + n, 0), added };
}

type Hunk = { from: number; to: number; lines: string[] };
/** The edits that turn a into b, as replaced ranges of a (longest common subsequence). */
export function hunks(a: string[], b: string[]): Hunk[] {
  const n = a.length;
  const m = b.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: Hunk[] = [];
  let [i, j] = [0, 0];
  let open: Hunk | null = null;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      if (open) out.push(open), (open = null);
      i++, j++;
    } else if (j < m && (i >= n || dp[i]![j + 1]! >= dp[i + 1]![j]!)) {
      open ??= { from: i, to: i, lines: [] };
      open.lines.push(b[j++]!);
    } else {
      open ??= { from: i, to: i, lines: [] };
      open.to = ++i;
    }
  }
  if (open) out.push(open);
  return out;
}

/** Where each line of b sat in a, for the lines the two share (b index -> a index). */
export function lineMap(a: string[], b: string[]): Map<number, number> {
  const map = new Map<number, number>();
  let [i, j] = [0, 0];
  for (const hunk of hunks(a, b)) {
    while (i < hunk.from) map.set(j++, i++);
    i = hunk.to;
    j += hunk.lines.length;
  }
  while (i < a.length && j < b.length) map.set(j++, i++);
  return map;
}

export function keepLineEndings(before: string, after: string): string {
  const [old, next] = [splitLines(before), splitLines(after)];
  const map = lineMap(old.map(lineBody), next.map(lineBody));
  const eol = eolOf(before);
  return next.map((line, index) => {
    const from = map.get(index);
    const existing = from === undefined ? "" : lineEnding(old[from]!);
    return lineBody(line) + (existing || (lineEnding(line) ? eol : ""));
  }).join("");
}

export function changedLineEndings(before: string, after: string): boolean {
  if (after.startsWith(before)) return false;
  const old = splitLines(before);
  // Match exact lines first so removing one of two identical lines with different endings can land.
  return hunks(old, splitLines(after)).some(({ from, to, lines }) => {
    const removed = old.slice(from, to);
    return [...lineMap(removed.map(lineBody), lines.map(lineBody))].some(([next, prev]) => {
      const ending = lineEnding(removed[prev]!);
      return ending && ending !== lineEnding(lines[next]!);
    });
  });
}

/** Undo of one night on a file someone edited since: the night's own edits reversed where their context still matches, later lines kept. */
export function undoOnto(current: string, after: string, before: string): { text: string; applied: number; missed: number } {
  const [a, b, cur] = [after.split("\n"), before.split("\n"), current.split("\n")];
  const lines = [...cur];
  let [applied, missed] = [0, 0];
  // hunks within 4 lines share context lines; undone one by one, the first would spoil the second's context
  const merged: Hunk[] = [];
  for (const hunk of hunks(a, b)) {
    const last = merged.at(-1);
    if (last && hunk.from - last.to < 4) merged[merged.length - 1] = { from: last.from, to: hunk.to, lines: [...last.lines, ...a.slice(last.to, hunk.from), ...hunk.lines] };
    else merged.push({ ...hunk, lines: [...hunk.lines] });
  }
  for (const hunk of merged.reverse()) {
    const ctxBefore = a.slice(Math.max(0, hunk.from - 2), hunk.from);
    const body = a.slice(hunk.from, hunk.to);
    const ctxAfter = a.slice(hunk.to, hunk.to + 2);
    const want = [...ctxBefore, ...body, ...ctxAfter];
    let best = -1;
    for (let at = 0; at + want.length <= lines.length; at++) {
      if (want.every((line, k) => lines[at + k] === line) && (best < 0 || Math.abs(at - (hunk.from - ctxBefore.length)) < Math.abs(best - (hunk.from - ctxBefore.length)))) best = at;
    }
    if (best < 0) {
      missed++;
      continue;
    }
    lines.splice(best + ctxBefore.length, body.length, ...hunk.lines);
    applied++;
  }
  return { text: lines.join("\n"), applied, missed };
}

/** One night's writes: each file's text before, null for a file the night created. Undo puts every byte back. */
export type Journal = Record<string, string | null>;
export function journalOf(before: Files, after: Files): Journal {
  const journal: Journal = {};
  for (const path of new Set([...Object.keys(before), ...Object.keys(after)])) if (before[path] !== after[path]) journal[path] = before[path] ?? null;
  return journal;
}
export function undoJournal(now: Files, journal: Journal): Files {
  const out = { ...now };
  for (const [path, was] of Object.entries(journal)) {
    if (was === null) delete out[path];
    else out[path] = was;
  }
  return out;
}
/** Undo with a later edit to MEMORY.md: the night's MEMORY.md edits reversed onto the edited file, side files put back whole. */
export function undoAfterEdit(now: Files, after: Files, journal: Journal): { files: Files; missed: number } {
  const out = undoJournal(now, journal);
  if ("MEMORY.md" in journal && journal["MEMORY.md"] !== null) {
    const undone = undoOnto(now["MEMORY.md"]!, after["MEMORY.md"]!, journal["MEMORY.md"]!);
    out["MEMORY.md"] = undone.text;
    return { files: out, missed: undone.missed };
  }
  return { files: out, missed: 0 };
}
export const sameFiles = (a: Files, b: Files) => treeSha(a) === treeSha(b);
