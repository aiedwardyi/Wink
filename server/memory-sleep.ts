// The idle tidy ("sleep"): once a bot has been quiet a while, two judges of different makers flag repeats, replaced notes and
// past one-offs, and a line both flag that passes the code gates moves into memory/dreamed.md, where recall still finds it.
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";

import { renameRetrying, writeFileAtomic } from "./atomic.ts";
import { anchored, DREAMED_FILE, DREAMED_HEAD, dreamedEntry, dreamedKeys, dreamedPath, markUndone, putBack, type ArchivedMove } from "./dream-archive.ts";
import { agreed, dreamPrompt, neverMoves, parseDream, planDream, standingPick, type DreamJudges, type Flag, type JudgeOut } from "./dream-judge.ts";
import { decisionSpan, secretLike, type NoteGenerator } from "./memory-pass.ts";
import type { DreamAsks, DryNotes } from "./dream-live.ts";
import { cleanerSkip, sha8 } from "./memory-clean.ts";
import type { RestItem, RestPlan } from "./note-rest-plan.ts";
import { backNow, isNight, lineMark, mergeResting, nextNightAt, pickMark, plainLine, renderResting, RESTING_FILE, restingPicks, restNoteKey, salvageResting, standing, standingOf, type RestLine, type RestNight } from "./note-rest.ts";
import { lessonNote } from "../shared/lesson-note.ts";
import { currentPicks, entryTime, PICKS_FILE, picksBlock, pickStamp, type PickEntry } from "./picks.ts";
import { redactRoomMemory } from "./redact.ts";
import { clearSwaps, loadedMemory, memoryFileRaw, rawRevision, readMemoryFile, readMemoryTopic, savedNotes, saveMemoryFile, shownMemory, workspaceDir } from "./workspace.ts";

export const SLEEP_IDLE_MS = 30 * 60_000;
export const SLEEP_GAP_MS = 6 * 60 * 60_000;
export const SLEEP_TIMEOUT_MS = 120_000;
const PROMPT_NOTES_MAX = 32_000;
const MOVES_MAX = 20;
const STATE_FILE = "memory-sleep.json";
// where older builds moved lines; its records still mark what someone put back
const HISTORY_DIR = "memory-history";

const refsSchema = z.array(z.string()).max(MOVES_MAX);
const tidySchema = z.object({
  duplicates: z.array(z.object({ keep: z.string(), drop: refsSchema })).max(MOVES_MAX).nullish(),
  disagree: z.array(z.tuple([z.string(), z.string()])).max(MOVES_MAX).nullish(),
});
const movedSchema = z.object({ at: z.number(), text: z.string(), by: z.string(), why: z.enum(["duplicate", "replaced", "expired"]), after: z.string().nullable(), cr: z.boolean(), left: z.number(), whole: z.literal(true).optional() });
const runSchema = z.object({ runId: z.string(), at: z.number(), beforeBytes: z.number(), afterBytes: z.number(), moves: z.array(movedSchema), undoneAt: z.number().optional() });
const restSchema = z.object({
  goAheads: z.number(), choices: z.number(), notes: z.number(), back: z.number(), beforeBytes: z.number(), afterBytes: z.number(), kept: z.number().optional(),
  items: z.array(z.object({ text: z.string().nullable(), back: z.boolean(), kind: z.enum(["go-ahead", "choice", "note"]).optional() })),
});
// a night that rests something: under its own key, since a build before it reads neither the "unused" moves nor a file that holds them under `run`
const nightSchema = runSchema.extend({
  moves: z.array(movedSchema.extend({ why: z.enum(["duplicate", "replaced", "expired", "unused"]) })),
  returned: z.array(z.object({ at: z.number(), text: z.string() })),
  rest: restSchema,
  // the night as the list has it, until every file is written; untold: its line in the chat is not said yet
  open: z.string().optional(),
  untold: z.boolean().optional(),
});
const olderSchema = nightSchema.pick({ runId: true, moves: true, returned: true });
// older: the nights before `night` that can still be undone, oldest first; back: what a chat is bringing back, until every file is written; undoing: the night an Undo takes back, until then too
const botStateSchema = z.object({ digest: z.string().optional(), at: z.number().optional(), run: runSchema.optional(), night: nightSchema.optional(), older: z.array(olderSchema).optional(), back: nightSchema.pick({ runId: true, at: true, moves: true, returned: true, open: true }).optional(), undoing: z.string().optional() });
const stateSchema = z.object({ bots: z.record(z.string(), botStateSchema) });

type BotState = z.infer<typeof botStateSchema>;
type OlderNight = z.infer<typeof olderSchema>;
/** What a night rests and brings back, with the bytes of notes and choices that load before and after it. */
export type RestCounts = z.infer<typeof restSchema>;
type JudgeLog = { input: number; output: number; ms: number };
type UndoResult = { ok: true; revision: string; restored: number; skipped: number } | { ok: false; error: "no-run" | "not-newest" | "undone" | "busy" };
type MemoryCleanRun = {
  runId: string; at: number; files: string[]; beforeBytes: number; afterBytes: number; merged: number; replaced: number; moved: number; undoneAt: number | null; undoable: boolean; rest?: RestCounts; older?: string[];
};
/** section: the index of the heading or label the note sits under, -1 for none; alone: no line under it belongs to it. */
export type NoteLine = { at: number; text: string; date?: string; section: number; alone: boolean };
type Why = "duplicate" | "replaced" | "expired";
export type Move = { at: number; text: string; by: string; why: Why };
/** What a night takes out of MEMORY.md: the judges' moves, and the small notes nobody used. */
export type NightMove = Omit<Move, "why"> & { why: Why | "unused" };

interface SleepLog {
  botId: string;
  notes?: number;
  sentNotes?: number;
  input?: number;
  output?: number;
  moved?: number;
  rested?: number;
  ms: number;
  judges?: Partial<Record<keyof DreamJudges, JudgeLog>>;
  /** Why nothing moved: a judge missing, failed or unreadable. */
  reason?: string;
  result: "saved" | "none" | "conflict" | "error" | "timeout" | "cancelled" | "dry" | "unjudged";
  mode?: "dry";
  wouldMove?: number;
  closes?: number;
  asked?: number;
  fellOut?: number;
  threads?: number;
  skipped?: number;
  unchecked?: number;
}

export interface MemorySleepDeps {
  dataDir: string;
  /** Every bot at boot, so a tidy owed before a restart still runs. */
  bots(): string[];
  /** Dreaming's mode, read again just before a move: only a bot set to live moves lines, every other bot dreams dry. */
  live(botId: string): boolean;
  /** Both must answer for anything to move; never one alone. Without it a night only follows restPlan. */
  judges?(botId: string): DreamJudges;
  /** The bot's Auto notes switch, read live; false on a PC that does not tidy this bot. */
  enabled(botId: string): boolean;
  /** Any turn of the bot running. */
  busy(botId: string): boolean;
  /** MEMORY.md or its dry plan changed on disk, so an open Memory page reloads it. */
  changed(botId: string): void;
  /** The tidy saved MEMORY.md as `after`, `before` without some lines, for memory sync to rank. */
  tidied?(botId: string, before: string, after: string): void;
  /** A live run archived `count` lines or changed what rests: the bot's morning line. */
  archived?(botId: string, run: { runId: string; count: number; rest?: Omit<RestCounts, "items"> }): void;
  /** Whether the bot's chats have the line of this run already: a stop can fall between the line and the record of it. */
  told?(botId: string, runId: string): boolean;
  /** What to rest tonight and what to load again; null when it could not look, and then nothing rests or comes back. */
  restPlan?(botId: string, signal: AbortSignal): Promise<RestPlan | null>;
  /** Dreaming (dream-live.ts): a dry bot's pass plans its asks and notes and writes nothing else. */
  dream?: {
    asks(botId: string, signal: AbortSignal): Promise<DreamAsks | null>;
    plan(botId: string, at: number, notes: DryNotes, asks: DreamAsks, rest?: RestCounts): void;
  };
  now?(): number;
}

export interface MemorySleep {
  /** Call when any turn of the bot settles: the tidy waits for SLEEP_IDLE_MS of quiet. */
  onSettled(botId: string): void;
  /** Call when any turn of the bot starts: a tidy still waiting on the model stops. */
  onTurn(botId: string): void;
  /** The newest live run, as the Memory row and the morning line read it. */
  latest(botId: string): MemoryCleanRun | null;
  /** Puts every line of the run back, but for what a later night took; the archive keeps them, so they never move again. */
  undo(botId: string, runId: string): UndoResult;
  /** Puts a plan made at `madeAt` in as a night would; for a bot that is not live, only says what it would do. Null when nothing in it applies. */
  rest(botId: string, plan: RestPlan, madeAt: number): { rest: RestCounts; live: boolean } | null;
  /** Takes items off a live bot's rest list between two nights; the last night keeps its Undo. False when it cannot now. */
  back(botId: string, items: readonly RestItem[]): boolean;
  idle(): Promise<void>;
  dispose(): void;
}

const BULLET = /^[-*+]\s+\S/;
const HEADING = /^#{1,6}\s/;
const FENCE = /^\s*(?:```|~~~)/;
const STAMP = /\(noted (\d{4}-\d{2}-\d{2})\)/;
const PROMPT_TAGS = /<\/?notes\b[^>]*>/gi;
// quotes, brackets and closing punctuation around a word; anything inside it (C++, -5%, jo.smith@) counts
const EDGE = /^["'`“‘([{«「『（]+|["'`”’)\]}»」』）,;:.!?。、，！？：；]+$/gu;
// words that turn or qualify what the rest of a note says
const NOT_WORDS = new Set(
  (
    "not no never none nothing nobody neither nor cannot without dont doesnt didnt isnt arent wasnt werent wont cant couldnt shouldnt wouldnt hasnt havent hadnt " +
    "used formerly former previously anymore ex until except unless instead rather but however although though over than less versus vs " +
    "avoid avoids avoided stop stops stopped quit quits maybe perhaps unsure wrong false cancelled canceled outdated " +
    "nicht kein keine keinen keiner nie niemals ohne niet geen nooit zonder pas jamais sans aucun aucune nunca sin ni jamás tampoco " +
    "não nao sem nem non mai senza né не нет без никогда ни 안 못 말고 아님 tidak bukan tanpa jangan belum không chưa chẳng değil yok hiç"
  ).split(" "),
);
const NOT_PARTS = /n['’]t$|않|없|아니|못|ない|ません|ず$|ぬ$|不|没|沒|别|別|無|无|非|未|勿|莫|ไม่|नहीं|मत|बिना/u;
// a hedge or a scope word narrows a newer note rather than turning the older one, and a hedged note is not sure enough to retire a fact
const HEDGES = new Set("maybe perhaps unsure but over than except unless".split(" "));

const withoutStamp = (text: string) => text.replace(STAMP, " ");
const body = (text: string) => withoutStamp(text).replace(/^\s*[-*+]\s+/, "").normalize("NFC");
/** The same text but for spacing, a full stop that ends it and the Auto Notes stamp: symbols, digits, emoji, marks, case and a closing ! all count. */
export const twinKey = (text: string) => body(text).replace(/\s+/g, " ").trim().replace(/(?<=(?:^|\s)[^\s.]+)[.。]+$/u, "");
export const tokens = (text: string) => body(text).split(/\s+/).map((token) => token.replace(EDGE, "")).filter(Boolean);
export const negates = (token: string) => NOT_WORDS.has(token.toLowerCase()) || NOT_PARTS.test(token.toLowerCase());
const ref = (line: NoteLine) => `L${line.at + 1}`;
const day = (now: number) => pickStamp(now).slice(0, 10);

// an indented line under the bullet, or text straight after it, is part of the same note
function alone(lines: string[], at: number): boolean {
  const next = lines[at + 1];
  if (next === undefined || BULLET.test(next) || HEADING.test(next)) return true;
  if (next.trim()) return false;
  const after = lines.slice(at + 2).find((line) => line.trim());
  return after === undefined || !/^\s/.test(after);
}

/** MEMORY.md's top-level bullets outside code and the Auto Notes decisions, each with the date its Auto Notes stamp gives; a line kept from a teammate is never tidied. */
export function noteLines(raw: string): NoteLine[] {
  const lines = raw.split("\n").map((line) => line.replace(/\r$/, ""));
  const span = decisionSpan(lines);
  let fenced = false;
  let section = -1;
  return lines.flatMap((text, at) => {
    if (FENCE.test(text)) {
      fenced = !fenced;
      return [];
    }
    if (fenced) return [];
    // a heading or a label (**Name**, Name:, - Name:): what the bullets after it belong to
    if (/^\S/.test(text) && (!BULLET.test(text) || /:\s*$/.test(text))) section = at;
    if (!BULLET.test(text) || lessonNote(text) || (span && at > span[0] && at < span[1])) return [];
    const note: NoteLine = { at, text, section, alone: alone(lines, at) };
    const date = STAMP.exec(text)?.[1];
    if (date) note.date = date;
    return [note];
  });
}

/** What a note stands under, the outermost first: each higher heading, then the nearest heading or label. */
export function headingsOver(line: NoteLine, lines: readonly string[]): string[] {
  const over: string[] = [];
  let level = Infinity;
  for (let at = line.section; at >= 0 && level > 1; at -= 1) {
    const depth = /^(#{1,6})\s/.exec(lines[at]!)?.[1]!.length ?? Infinity;
    if (at === line.section || depth < level) over.unshift(lines[at]!.replace(/\r$/, ""));
    level = Math.min(level, depth);
  }
  return over;
}

/** keep says all drop says: keep starts with drop's words, and what it adds turns none of them. */
function holds(keep: string, drop: string): boolean {
  const [have, need] = [tokens(keep), tokens(drop)];
  return need.length > 0 && need.length <= have.length && need.every((token, index) => have[index] === token) && !have.slice(need.length).some(negates);
}

/** newer replaced older: Auto Notes stamped both, newer is later, and it says every word of older again with a word that turns it. A swapped word (peanuts, shellfish) is two notes that can both hold. */
export function replaces(newer: NoteLine, older: NoteLine): boolean {
  if (!newer.date || !older.date || newer.date <= older.date) return false;
  const words = (line: NoteLine) => tokens(line.text).map((token) => token.toLowerCase());
  const [before, after] = [words(older), words(newer)];
  const added = after.filter((word) => !before.includes(word));
  return before.length > 0 && before.every((word) => after.includes(word)) && !added.some((word) => HEDGES.has(word)) && added.some(negates);
}

export function tidyPrompt(notes: NoteLine[]): string {
  const clean = (text: string) => text.replace(PROMPT_TAGS, " ");
  return [
    "You tidy a bot's notes. Find only two things:",
    "- duplicates: notes that say the same thing. keep is the one that says it best; drop lists the ones it fully covers.",
    "- disagree: two notes about the same thing that cannot both be true now, like a preference the user later changed.",
    "Notes that add different details are not duplicates, and two notes that can both be true do not disagree. When unsure, leave them out. Never judge which side is right.",
    'Reply with JSON only: {"duplicates": [{"keep": "L3", "drop": ["L9"]}], "disagree": [["L4", "L12"]]}, or {"duplicates": [], "disagree": []} when nothing qualifies.',
    "",
    "NOTES:",
    "<notes>",
    ...notes.map((line) => `${ref(line)}: ${clean(line.text)}`),
    "</notes>",
  ].join("\n");
}

export function parseTidy(output: string): z.infer<typeof tidySchema> {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end < start) return {};
  try {
    const parsed = tidySchema.safeParse(JSON.parse(output.slice(start, end + 1)));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** The head and the newest lines load; only the cut middle does not. */
export function loadWindow(raw: string) {
  const view = loadedMemory(raw);
  const head = view.text.split("\n").length;
  const all = raw.split("\n");
  const tail = view.newest === undefined ? Infinity : (all.at(-1) === "" ? all.length - 1 : all.length) - view.newest.split("\n").length;
  return { head, loaded: (line: NoteLine) => line.at < head || line.at >= tail };
}

/** What to move: exact twins, then up to MOVES_MAX of the model's duplicates and disagreements a strict check agrees with. Anything unsure stays, and so does a line in `movedBefore`, the twin keys history records as moved out: someone put it back. */
export function planTidy(raw: string, reply = "", movedBefore: ReadonlySet<string> = new Set()): Move[] {
  const lines = noteLines(raw);
  const notes = new Map(lines.map((line) => [ref(line), line] as const));
  const { head, loaded } = loadWindow(raw);
  const moves: Move[] = [];
  const gone = new Set<NoteLine>();
  const kept = new Set<NoteLine>();
  let guessed = 0;
  // a twin merge is certain; a model's moves are capped per run
  const move = (line: NoteLine | undefined, by: NoteLine | undefined, why: Why, model = true) => {
    if (!line || !by || line === by || (model && guessed >= MOVES_MAX) || gone.has(line) || gone.has(by) || kept.has(line) || movedBefore.has(twinKey(line.text))) return;
    // only whole notes, under the same heading, and never in favor of a line the prompt does not load; a head duplicate stays, since the newest lines roll out
    if (!line.alone || !by.alone || line.section !== by.section || (loaded(line) && !loaded(by)) || (why === "duplicate" && line.at < head && by.at >= head)) return;
    moves.push({ at: line.at, text: line.text, by: by.text, why });
    if (model) guessed += 1;
    gone.add(line);
    kept.add(by);
  };
  const twins = new Map<string, NoteLine[]>();
  for (const line of lines) {
    const text = twinKey(line.text);
    const key = `${line.section} ${text}`;
    if (text) twins.set(key, [...(twins.get(key) ?? []), line]);
  }
  for (const group of twins.values()) {
    const top = group.filter((line) => line.at < head);
    const shown = top.length ? top : group.filter(loaded);
    const pool = shown.length ? shown : group;
    // the newest: notes are appended, so the last copy, unless an earlier one carries a later stamp
    const keep = pool.reduce((best, line) => (best.date && line.date && best.date > line.date ? best : line));
    // an undated copy away from the others may mean something where it sits, like a step done twice or a note under a bullet used as a label
    const together = (line: NoteLine) => lines.every((each) => each.at < Math.min(line.at, keep.at) || each.at > Math.max(line.at, keep.at) || group.includes(each));
    for (const line of group) if (line.date || keep.date || together(line)) move(line, keep, "duplicate", false);
  }
  const { duplicates, disagree } = parseTidy(reply);
  for (const { keep, drop } of duplicates ?? []) {
    const by = notes.get(keep);
    for (const each of drop) {
      const line = notes.get(each);
      // only a later note folds in an earlier one: an older or undated line may narrow what the later one says
      if (line?.date && by?.date && by.date > line.date && holds(by.text, line.text)) move(line, by, "duplicate");
    }
  }
  for (const [a, b] of disagree ?? []) {
    const [x, y] = [notes.get(a), notes.get(b)];
    if (x && y && replaces(y, x)) move(x, y, "replaced");
    else if (x && y && replaces(x, y)) move(y, x, "replaced");
  }
  return moves.sort((p, q) => p.at - q.at);
}

/** raw without the lines at these indexes; nothing is ever added. */
export function withoutLines(raw: string, at: readonly number[]): string {
  const drop = new Set(at);
  return raw.split("\n").filter((_, index) => !drop.has(index)).join("\n");
}

// appended, never written over: a file that cannot be opened stops the tidy; the returned undo takes the entry back off the end
function appendArchive(path: string, entry: string): () => void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let undo: () => void;
  try {
    writeFileSync(path, `${DREAMED_HEAD}\n${entry}\n`, { flag: "wx", mode: 0o600 });
    undo = () => rmSync(path, { force: true });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    const size = statSync(path).size;
    appendFileSync(path, `\n${entry}\n`);
    undo = () => truncateSync(path, size);
  }
  return () => {
    try {
      undo();
    } catch {
      // a record left behind repeats a move, it loses nothing
    }
  };
}

const MOVED = /^- ("(?:[^"\\\n]|\\.)*") replaced by /gm;

/** The twin key of every line the archive or an older build's history records as moved out. */
function movedKeys(botId: string): Set<string> {
  const dir = join(workspaceDir(botId), HISTORY_DIR);
  const keys = new Set<string>();
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  for (const name of names.filter((each) => /^\d{4}-\d{2}\.md$/.test(each))) {
    for (const [, json] of readFileSync(join(dir, name), "utf8").matchAll(MOVED)) {
      try {
        keys.add(twinKey(JSON.parse(json!)));
      } catch {
        // a line someone edited by hand
      }
    }
  }
  for (const key of dreamedKeys(botId)) keys.add(key);
  return keys;
}

function sleepMemory(botId: string): string | null {
  try {
    return readFileSync(join(workspaceDir(botId), "MEMORY.md"), "utf8");
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT" ? "" : null;
  }
}

/** The archive first, then MEMORY.md without the moved lines; false, with the record taken back, when another writer got to MEMORY.md first. */
function moveOut(botId: string, raw: string, revision: string, runId: string, moves: readonly NightMove[], now: number, tidied: MemorySleepDeps["tidied"], text = withoutLines(raw, moves.map(({ at }) => at))): boolean {
  const path = join(workspaceDir(botId), "MEMORY.md");
  if (rawRevision(raw) !== revision || sleepMemory(botId) !== raw) return false;
  const undo = moves.length ? appendArchive(dreamedPath(botId), dreamedEntry(runId, moves, now)) : () => {};
  // the file the save replaces: another program's save that landed first, in place or by a rename of its own, is in it
  const held = `${path}.${process.pid}.${randomUUID()}.held`;
  try {
    writeFileAtomic(path, text, { mode: 0o600, keep: held });
  } catch (error) {
    rmSync(held, { force: true });
    undo();
    throw error;
  }
  let landed: boolean;
  try {
    landed = readFileSync(held, "utf8") !== raw;
    if (landed) renameRetrying(held, path);
  } catch (error) {
    console.warn(`[memory-sleep] could not check or put back a save made during the tidy; it is in ${held}`);
    throw error;
  }
  if (landed) {
    undo();
    return false;
  }
  tidied?.(botId, raw, text);
  rmSync(held, { force: true });
  return true;
}

const GOAL_NOTE = /^[-*+]\s+(?:\*\*)?(?:goals?\b|목표)/i;
const SIDE_FILE = /memory\/\S+\.md/i;
const lead = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase().slice(0, 20);
// the newest time the user touched it: the pick, a fresh tap or a tweak
export const touchedAt = (entry: PickEntry) => Math.max(...[entry, ...entry.tweaks.map(({ at }) => ({ id: at }))].map(entryTime));
const restPath = (botId: string) => join(workspaceDir(botId), "memory", RESTING_FILE);

/** A timeline that cannot be read has no pick to rest. */
function timelineOf(botId: string): string {
  try {
    return readMemoryTopic(botId, PICKS_FILE) ?? "";
  } catch {
    return "";
  }
}

type Judged = { shownNotes: NoteLine[]; logs: Partial<Record<keyof DreamJudges, JudgeLog>>; flags: Flag[] | null; reason?: string; out?: DryNotes["reason"] };
type AskedRest = { plan: RestPlan; before: string; madeAt: number };
type Rest = { lines: RestLine[]; moves: NightMove[]; text: string; returned: Array<{ at: number; text: string }>; nights: RestNight[]; torn: boolean; counts: RestCounts };

/** Puts a note back below the row its mark names, else at the end; returns where. */
function placeNote(rows: string[], { text, mark }: RestLine): number {
  const above = rows.findIndex((row) => row.trim() && lineMark(row) === mark);
  let at = above + 1;
  if (above < 0 && mark !== lineMark(undefined)) at = rows.at(-1) === "" ? rows.length - 1 : rows.length;
  else if (/^#/.test(rows[above] ?? "")) while (at < rows.length - 1 && !rows[at]!.trim()) at += 1;
  rows.splice(at, 0, text + (at < rows.length && rows[Math.max(above, 0)]?.endsWith("\r") ? "\r" : ""));
  return at;
}

const loadedBytes = (timeline: string, notes: string, nights: readonly RestNight[]) => Buffer.byteLength(shownMemory(loadedMemory(notes)) + picksBlock(timeline, undefined, undefined, restingPicks(timeline, nights)));

function restCounts(lines: readonly RestLine[], timeline: string, before: readonly [notes: string, nights: readonly RestNight[]], after: readonly [notes: string, nights: readonly RestNight[]]): RestCounts {
  const count = (kind: RestLine["kind"], why?: RestLine["why"]) => lines.filter((line) => !line.back && line.kind === kind && (!why || line.why === why)).length;
  return {
    goAheads: count("pick", "go-ahead"), choices: count("pick", "small-unused"), notes: count("note"), back: lines.filter((line) => line.back).length,
    beforeBytes: loadedBytes(timeline, ...before), afterBytes: loadedBytes(timeline, ...after),
    kept: shownMemory(loadedMemory(after[0])).split("\n").filter((line) => BULLET.test(line)).length + new Set(currentPicks(timeline).map(({ id }) => id)).size - restingPicks(timeline, after[1]).size,
    items: lines.map((line) => ({ text: (line.kind === "note" ? cleanerSkip : secretLike)(line.text) ? null : redactRoomMemory(line.text), back: line.back, kind: line.kind === "note" ? "note" : line.why === "go-ahead" ? "go-ahead" : "choice" })),
  };
}

/** What of a plan still holds beside the judges' `taken` moves: never a goal, a rule, a pointer, a pick changed since the plan was made, what a person put back, or anything once the chat it read has changed. */
function planRest(botId: string, raw: string, { plan, before, madeAt }: AskedRest, taken: readonly Move[]): Rest {
  const list = readMemoryTopic(botId, RESTING_FILE);
  const { nights, whole } = salvageResting(list ?? "");
  const now = standing(nights);
  const timeline = timelineOf(botId);
  const was = new Map(currentPicks(before).map((entry) => [entry.id, pickMark(entry)]));
  const picks = new Map(currentPicks(timeline).map((entry) => [entry.id, entry]));
  const all = raw.split("\n").map(plainLine);
  const notes = noteLines(raw);
  const rest = plan.rest.length && plan.stands?.() === false ? [] : plan.rest;
  const moved = rest.some(({ kind }) => kind === "note") ? movedKeys(botId) : new Set<string>();
  const lines: RestLine[] = [];
  const moves: NightMove[] = [...taken];
  for (const item of new Map(rest.map((each) => [`${each.kind} ${each.id}`, each])).values()) {
    const last = standingOf(now, item);
    if (last && (!last.back || last.kept)) continue;
    if (item.kind === "pick") {
      const entry = picks.get(item.id);
      if (!entry || was.get(item.id) !== pickMark(entry) || touchedAt(entry) > madeAt) continue;
      if (standingPick(entry)) continue;
      const said = item.text.replace(/\s+/g, " ").toLowerCase();
      if (said.includes(lead(entry.key)) || said.includes(lead(entry.picked))) lines.push({ ...item, back: false, mark: pickMark(entry) });
      continue;
    }
    const [line, twin] = notes.filter(({ text }) => sha8(text) === item.id);
    if (!line || twin || !line.alone || neverMoves(line, all) || GOAL_NOTE.test(line.text) || SIDE_FILE.test(line.text) || (!last && moved.has(twinKey(line.text)))) continue;
    if (taken.some(({ at, by }) => at === line.at || by.split("\n").includes(line.text))) continue;
    moves.push({ at: line.at, text: line.text, by: "", why: "unused" });
    lines.push({ ...item, text: line.text, back: false, mark: "" });
  }
  moves.sort((p, q) => p.at - q.at);
  const gone = new Set(moves.map(({ at }) => at));
  for (const line of lines) {
    if (line.kind === "note") line.mark = lineMark(all.findLast((text, at) => text.trim() && !gone.has(at) && at < moves.find((move) => move.text === line.text)!.at));
  }
  const rows = withoutLines(raw, [...gone]).split("\n");
  const returned: Rest["returned"] = [];
  // the person may have undone its return since the plan was made
  const due = plan.back.filter((item) => standingOf(now, item)?.undone === item.undone);
  // a cut list may have lost the line that loads an item again, so all it still names does
  const back = (whole ? due.map((item) => ({ ...standingOf(now, item), lastUsed: item.lastUsed })) : [...now.values()]).filter((line) => line.back === false) as RestLine[];
  const present = new Set(back.some((line) => line.kind === "note") ? savedNotes(botId, raw).all.split("\n").map(restNoteKey) : []);
  // notes that left together share the line above them, so the last goes in first
  for (const line of back.reverse()) {
    if (line.kind === "note" && !present.has(restNoteKey(line.text))) {
      returned.push({ at: placeNote(rows, line), text: line.text });
    }
    lines.push({ ...line, back: true });
  }
  const text = rows.join("\n");
  return {
    lines, moves, text, returned, nights, torn: list !== null && !whole,
    counts: restCounts(lines, timeline, [raw, whole ? nights : []], [text, [...nights, { runId: "", at: 0, lines }]]),
  };
}

/** Saves the list, a torn one set aside first; the returned undo puts the old file back. */
function writeRestList(botId: string, nights: readonly RestNight[]): () => void {
  const path = restPath(botId);
  const old = readMemoryTopic(botId, RESTING_FILE);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (old !== null && !salvageResting(old).whole) writeFileAtomic(path.replace(/\.md$/, `.conflict-${sha8(old)}.md`), old, { mode: 0o600 });
  writeFileAtomic(path, renderResting(nights), { mode: 0o600 });
  return () => (old === null ? rmSync(path, { force: true }) : writeFileAtomic(path, old, { mode: 0o600 }));
}

/** A night another PC ran, read off the list: where its notes were and what it brought back. */
function offList(raw: string, { runId, lines }: RestNight): OlderNight {
  const notes = lines.filter(({ kind }) => kind === "note");
  const held = raw.split("\n").map(plainLine);
  const returned = notes.filter(({ back, text }) => back && held.includes(text)).map(({ text }) => ({ at: held.indexOf(text), text })).sort((p, q) => p.at - q.at);
  const rows = raw.split("\n").filter((row) => !returned.some(({ text }) => text === plainLine(row)));
  const gone = notes.filter(({ back, text }) => !back && !held.includes(text));
  // notes that left together share the line above them, so the last goes in first
  for (const line of [...gone].reverse()) placeNote(rows, line);
  const was = rows.map(plainLine);
  return { runId, returned, moves: anchored(rows.join("\n"), gone.map(({ text }) => ({ at: was.indexOf(text), text, by: "", why: "unused" as const }))) };
}

/** raw as it was before the night; again: the night on a text an older one was undone in, with its places there. */
function unwind(raw: string, night: OlderNight, superseded?: (text: string) => boolean) {
  const rows = raw.split("\n");
  const held = rows.map(plainLine);
  const came = anchored(raw, night.returned.map(({ text }) => ({ at: held.indexOf(text), text, by: "", why: "unused" as const })).filter(({ at }) => at >= 0));
  // the notes this night brought back go first, the last one in first, so every index still fits
  for (const { at, text } of [...night.returned].reverse()) {
    const found = plainLine(rows[at] ?? "") === text ? at : rows.findIndex((row) => plainLine(row) === text);
    if (found >= 0) rows.splice(found, 1);
  }
  const again = (text: string) => {
    const lines = text.split("\n").map(plainLine);
    const kept = night.moves.filter((move) => held.includes(move.text));
    const out = anchored(text, night.moves.filter((move) => !held.includes(move.text)).map((move) => ({ ...move, at: lines.indexOf(move.text) })).filter(({ at }) => at >= 0));
    const left = withoutLines(text, out.map(({ at }) => at));
    const loads = new Set(left.split("\n").map(plainLine));
    return { text: putBack(left, came).text, night: { runId: night.runId, moves: [...kept, ...out], returned: night.returned.filter((line) => !loads.has(line.text)) } };
  };
  return { ...putBack(rows.join("\n"), night.moves as ArchivedMove[], superseded), again };
}

const stopped = (signal: AbortSignal) => (signal.reason === "cancelled" ? "cancelled" : "timeout");

/** Tidies each bot's MEMORY.md once it has been quiet SLEEP_IDLE_MS, only when it changed since its last tidy, at most once per SLEEP_GAP_MS. Never on the reply path. */
export function createMemorySleep(deps: MemorySleepDeps): MemorySleep {
  const now = deps.now ?? Date.now;
  const statePath = join(deps.dataDir, STATE_FILE);
  const bots = new Map<string, BotState>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const queue: string[] = [];
  let running: { botId: string; done: Promise<void>; controller: AbortController } | undefined;
  let disposed = false;
  // the look has no clock and keeps each day it read, so only the end of the app stops it
  const ended = new AbortController();

  const savedAt = () => statSync(statePath, { throwIfNoEntry: false })?.mtimeMs;
  let read: number | undefined;
  // read again once scripts/rest-now.ts saved a night beside the running app
  const load = () => {
    const at = savedAt();
    if (at === undefined || at === read) return;
    read = at;
    try {
      const saved = stateSchema.parse(JSON.parse(readFileSync(statePath, "utf8"))).bots;
      bots.clear();
      for (const [botId, record] of Object.entries(saved)) bots.set(botId, record);
    } catch {
      // first run or unreadable: start empty
    }
  };
  load();

  const save = () => {
    try {
      writeFileAtomic(statePath, `${JSON.stringify({ bots: Object.fromEntries(bots) })}\n`, { mode: 0o600 });
      read = savedAt();
      return true;
    } catch (error) {
      console.warn(`[memory-sleep] state save failed (${error instanceof Error ? error.name : "error"})`);
      return false;
    }
  };
  const log = (fields: SleepLog) => console.info(`[memory-sleep] ${JSON.stringify(fields)}`);

  const arm = (botId: string, wait = SLEEP_IDLE_MS) => {
    if (disposed) return;
    clearTimeout(timers.get(botId));
    const timer = setTimeout(() => {
      timers.delete(botId);
      if (!queue.includes(botId)) queue.push(botId);
      pump();
    }, wait);
    timer.unref?.();
    timers.set(botId, timer);
  };

  // the day counts: a one-off note expires without MEMORY.md changing
  const digestOf = (raw: string, dry = false) => createHash("sha256").update(JSON.stringify(dry ? [raw, "pair", day(now()), "dry"] : [raw, "pair", day(now())])).digest("hex").slice(0, 16);

  // both judges read the same notes at once; flags is null, with the reason, unless both answered with what was asked
  const judge = async (botId: string, lines: NoteLine[], signal: AbortSignal): Promise<Judged> => {
    if (!deps.judges) return { shownNotes: [], logs: {}, flags: [] };
    let used = 0;
    const shownNotes = lines.filter((line) => (used += Buffer.byteLength(line.text, "utf8") + 8) <= PROMPT_NOTES_MAX);
    const judges = deps.judges(botId);
    const logs: Partial<Record<keyof DreamJudges, JudgeLog>> = {};
    const missing = (Object.keys(judges) as (keyof DreamJudges)[]).filter((name) => typeof judges[name] !== "function");
    if (shownNotes.length < 2) return { shownNotes, logs, flags: [] };
    if (missing.length) {
      const out = judges[missing[0]!] as JudgeOut | null;
      return { shownNotes, logs, flags: null, reason: `${missing.join(" and ")} judge unavailable`, out: { judge: missing[0]!, ...(out ?? { why: "unavailable" as const }) } };
    }
    const today = day(now());
    const prompt = dreamPrompt(shownNotes, today);
    const ask = async (name: keyof DreamJudges, generate: NoteGenerator) => {
      const spent: JudgeLog = { input: 0, output: 0, ms: 0 };
      logs[name] = spent;
      const started = now();
      try {
        return parseDream(await generate(prompt, signal, (usage) => {
          spent.input += usage?.input ?? 0;
          spent.output += usage?.output ?? 0;
        }), shownNotes, today);
      } finally {
        spent.ms = now() - started;
      }
    };
    const [claude, gemini] = await Promise.allSettled([ask("claude", judges.claude as NoteGenerator), ask("gemini", judges.gemini as NoteGenerator)]);
    if (signal.aborted) throw signal.reason;
    const failed = ([["claude", claude], ["gemini", gemini]] as const).find(([, result]) => result.status === "rejected" || result.value === null);
    if (failed) {
      const rejected = failed[1].status === "rejected";
      return { shownNotes, logs, flags: null, reason: `${failed[0]} judge ${rejected ? "failed" : "reply unreadable"}`, out: { judge: failed[0], why: rejected ? "failed" as const : "unreadable" as const } };
    }
    return { shownNotes, logs, flags: agreed((claude as PromiseFulfilledResult<Flag[]>).value, (gemini as PromiseFulfilledResult<Flag[]>).value) };
  };
  const spent = (logs: Partial<Record<keyof DreamJudges, JudgeLog>>) => ({
    input: Object.values(logs).reduce((sum, each) => sum + each.input, 0),
    output: Object.values(logs).reduce((sum, each) => sum + each.output, 0),
    judges: logs,
  });
  // only a plan that moves something reads the archive, for the lines someone put back
  const planMoves = (botId: string, raw: string, flags: Flag[]) => {
    const moves = planDream(raw, flags, day(now()));
    return moves.length ? planDream(raw, flags, day(now()), movedKeys(botId)) : moves;
  };

  const askRest = async (botId: string): Promise<AskedRest | null> => {
    const [before, madeAt] = [timelineOf(botId), now()];
    try {
      const plan = await deps.restPlan?.(botId, ended.signal);
      return plan ? { plan, before, madeAt } : null;
    } catch (error) {
      console.warn(`[memory-sleep] rest plan failed (${error instanceof Error ? error.name : "error"})`);
      return null;
    }
  };

  // ends a night or a return the app stopped in the middle of; a file it had written already stays as it is; false when MEMORY.md cannot be read or another writer got to it first
  const finish = (botId: string): boolean => {
    if (!finishNight(botId)) return false;
    const { undoing, ...record } = bots.get(botId) ?? {};
    if (!undoing) return true;
    const result = undo(botId, undoing, true);
    if (result.ok) return true;
    if (result.error === "busy") return false;
    // the night is on no list any more
    bots.set(botId, record);
    save();
    return true;
  };

  const finishNight = (botId: string): boolean => {
    const { back, night } = bots.get(botId) ?? {};
    const begun = back ?? night;
    if (!begun?.open) return true;
    const raw = sleepMemory(botId);
    if (raw === null) return false;
    const { open, runId, at: nightAt, moves, returned } = begun;
    const list = salvageResting(readMemoryTopic(botId, RESTING_FILE) ?? "").nights;
    const undoneAt = night?.undoneAt ?? list.find((each) => each.runId === runId)?.undoneAt;
    if (!back && night && undoneAt !== undefined) {
      bots.set(botId, { ...bots.get(botId), night: { ...night, undoneAt, open: undefined, untold: undefined } });
      return save();
    }
    const others = standing(list.filter((each) => each.runId !== runId));
    const writeList = () => writeRestList(botId, salvageResting(mergeResting(readMemoryTopic(botId, RESTING_FILE) ?? "", open)).nights);
    // a return writes the list last: a stop before it leaves the note in both, never in neither
    if (!back) writeList();
    if (moves.length && !readMemoryTopic(botId, basename(DREAMED_FILE))?.includes(`(run ${runId})`)) appendArchive(dreamedPath(botId), dreamedEntry(runId, moves, nightAt));
    const rows = raw.split("\n");
    const copies = (text: string) => rows.filter((row) => plainLine(row) === text).length;
    for (const { at, text, left } of [...moves].reverse()) {
      if (copies(text) > left) rows.splice(plainLine(rows[at] ?? "") === text ? at : rows.findIndex((row) => plainLine(row) === text), 1);
    }
    // a note corrected since then is off the list or there in its new words
    const present = new Set(returned.length ? savedNotes(botId, rows.join("\n")).all.split("\n").map(restNoteKey) : []);
    for (const { at, text } of returned) {
      if (standingOf(others, { kind: "note", id: sha8(text) })?.back || present.has(restNoteKey(text))) continue;
      rows.splice(at, 0, text + (at < rows.length && rows[Math.max(at - 1, 0)]?.endsWith("\r") ? "\r" : ""));
      present.add(restNoteKey(text));
    }
    const text = rows.join("\n");
    // the same text means a stop right after it was saved, before the sync was told
    const before = text === raw ? unwind(raw, { runId, moves, returned }).text : raw;
    if (text !== raw && saveMemoryFile(botId, text, rawRevision(raw)).conflict) return false;
    if (before !== text) deps.tidied?.(botId, before, text);
    if (back) writeList();
    bots.set(botId, { ...bots.get(botId), ...(back ? { back: undefined } : { night: { ...night!, open: undefined } }) });
    save();
    return true;
  };

  const tell = (botId: string, again = false) => {
    const record = bots.get(botId);
    if (!record?.night?.untold) return;
    const { open: _open, untold: _untold, ...night } = record.night;
    deps.changed(botId);
    const { items: _items, ...shown } = night.rest;
    if (night.undoneAt === undefined && !(again && deps.told?.(botId, night.runId))) deps.archived?.(botId, { runId: night.runId, count: night.moves.length, rest: shown });
    bots.set(botId, { ...record, night });
    save();
  };

  // the record Undo reads, the list, the archive and MEMORY.md, as one night; false when another writer got to MEMORY.md first
  const putRest = (botId: string, raw: string, revision: string, rest: Rest, at: number): boolean => {
    const { lines, moves, text, returned, nights, counts } = rest;
    const runId = createHash("sha256").update(JSON.stringify([day(now()), nights.length, moves.map((move) => move.text), lines.map(({ kind, id, back }) => [kind, id, back])])).digest("hex").slice(0, 16);
    const night = { runId, at: nextNightAt(nights, now()), lines };
    const before = bots.get(botId) ?? {};
    const { digest, night: last, older = [] } = before;
    bots.set(botId, {
      digest, at, older: last && last.undoneAt === undefined ? [...older, olderSchema.parse(last)] : older,
      night: { runId, at, beforeBytes: Buffer.byteLength(raw), afterBytes: Buffer.byteLength(text), moves: anchored(raw, moves), returned, rest: counts, open: renderResting([night]), untold: true },
    });
    let landed = false;
    try {
      if (!save()) throw new Error("the record of the night could not be saved");
      const takeBack = writeRestList(botId, [...nights, night]);
      try {
        landed = text === raw || moveOut(botId, raw, revision, runId, moves, now(), deps.tidied, text);
      } finally {
        if (!landed) takeBack();
      }
    } finally {
      if (!landed) {
        bots.set(botId, before);
        save();
      }
    }
    if (landed) tell(botId);
    return landed;
  };

  // dry: the moves Sleep would make, with MEMORY.md and the archive untouched
  const dryNotes = async (botId: string, signal: AbortSignal, before: string | undefined): Promise<DryNotes & { digest?: string; fields?: Partial<SleepLog> }> => {
    if (!deps.enabled(botId)) return { state: "off-here", moves: [] };
    if (!deps.judges) return { state: "checked", moves: [] };
    const raw = memoryFileRaw(botId);
    const memory = readMemoryFile(botId);
    const digest = digestOf(raw, true);
    if (before === digest) return { state: "unchanged", moves: [] };
    const lines = noteLines(raw);
    let asked: Awaited<ReturnType<typeof judge>>;
    try {
      asked = await judge(botId, lines, signal);
    } catch {
      return { state: signal.aborted ? "stopped" : "error", moves: [] };
    }
    const fields = { notes: lines.length, sentNotes: asked.shownNotes.length, ...spent(asked.logs), ...(asked.reason ? { reason: asked.reason } : {}) };
    if (!asked.flags) return { state: "no-model", moves: [], ...(asked.out ? { reason: asked.out } : {}), fields };
    if (deps.busy(botId) || readMemoryFile(botId).revision !== memory.revision) return { state: "conflict", moves: [], fields };
    return { state: "checked", moves: planMoves(botId, raw, asked.flags), digest, fields };
  };

  const dryRun = async (botId: string, signal: AbortSignal, dream: NonNullable<MemorySleepDeps["dream"]>) => {
    if (deps.busy(botId)) return arm(botId);
    const record = bots.get(botId) ?? {};
    const waited = now() - (record.at ?? -Infinity);
    if (waited >= 0 && waited < SLEEP_GAP_MS) return arm(botId, SLEEP_GAP_MS - waited);
    const started = now();
    bots.set(botId, { ...record, at: started });
    save();
    // asks first: they have no model step, so a turn that stops the notes part loses none of them
    const asks = await dream.asks(botId, signal);
    if (disposed) return;
    if (!asks) return log({ botId, mode: "dry", ms: now() - started, result: signal.aborted ? stopped(signal) : "error" });
    const plan = deps.enabled(botId) ? await askRest(botId) : null;
    const notes = await dryNotes(botId, signal, record.digest);
    if (disposed) return;
    const rest = plan && planRest(botId, memoryFileRaw(botId), plan, notes.moves);
    dream.plan(botId, started, { state: notes.state, moves: notes.moves, ...(notes.reason ? { reason: notes.reason } : {}) }, asks, rest?.lines.length ? rest.counts : undefined);
    deps.changed(botId);
    if (notes.digest) {
      bots.set(botId, { ...bots.get(botId), at: started, digest: notes.digest });
      save();
    }
    const count = (op: string) => asks.items.filter((item) => item.op === op).length;
    log({ botId, mode: "dry", ...notes.fields, wouldMove: notes.moves.length, closes: count("close"), asked: count("ask"), fellOut: count("fall-out"), threads: asks.threads, skipped: asks.skipped, unchecked: asks.unchecked, ms: now() - started, result: "dry" });
  };

  const run = async (botId: string, signal: AbortSignal) => {
    load();
    const { undoing } = bots.get(botId) ?? {};
    if (!finish(botId)) return arm(botId);
    if (undoing) deps.changed(botId);
    tell(botId, true);
    if (!deps.live(botId)) return deps.dream ? dryRun(botId, signal, deps.dream) : undefined;
    if (!deps.enabled(botId)) return;
    if (deps.busy(botId)) return arm(botId);
    const record = bots.get(botId) ?? {};
    const before = sleepMemory(botId);
    if (before === null || record.digest === digestOf(before)) return;
    const waited = now() - (record.at ?? -Infinity);
    // a stamp ahead of the clock does not count: a wait past 2^31 ms fires at once, over and over
    if (waited >= 0 && waited < SLEEP_GAP_MS) return arm(botId, SLEEP_GAP_MS - waited);
    const started = now();
    // the gap counts from the start, so a run that fails or is cut short waits it out too
    bots.set(botId, { ...record, at: started });
    save();
    const plan = await askRest(botId);
    // read after the look, which takes minutes
    const raw = sleepMemory(botId);
    if (raw === null) return;
    const revision = rawRevision(raw);
    const lines = noteLines(raw);
    const again = () => {
      log({ botId, notes: lines.length, ms: now() - started, result: "conflict" });
      // the look kept the days it read, so without judges trying again costs nothing
      if (!deps.judges) {
        bots.set(botId, record);
        save();
      }
      return arm(botId);
    };
    let asked: Awaited<ReturnType<typeof judge>>;
    try {
      asked = await judge(botId, lines, signal);
    } catch {
      if (!plan || disposed || signal.reason === "cancelled") {
        if (!disposed) log({ botId, ms: now() - started, result: signal.aborted ? stopped(signal) : "error" });
        return;
      }
      asked = { shownNotes: [], logs: {}, flags: null, reason: "judges stopped", out: { judge: "claude", why: "failed" } };
    }
    if (disposed || !deps.enabled(botId)) return;
    const base = { botId, notes: lines.length, sentNotes: asked.shownNotes.length, ms: 0, ...spent(asked.logs) };
    // one judge alone never moves a line, so the night passes and the next quiet spell asks both again
    if (!asked.flags && !plan) return log({ ...base, reason: asked.reason, ms: now() - started, result: "unjudged" });
    // a turn or an editor may have written while the judges ran: theirs wins, the tidy waits for the next quiet spell
    if (deps.busy(botId) || sleepMemory(botId) !== raw) return again();
    if (!deps.live(botId)) return log({ ...base, ms: now() - started, result: "dry" });
    let moves: Move[];
    let runId = "";
    let rest: Rest | null;
    try {
      moves = asked.flags ? planMoves(botId, raw, asked.flags) : [];
      rest = plan && planRest(botId, raw, plan, moves);
      if (rest?.lines.length) {
        if (!putRest(botId, raw, revision, rest, started)) return again();
        // a night without the judges leaves the notes to them, so the next quiet spell asks again
        if (asked.flags) {
          bots.set(botId, { ...bots.get(botId), digest: digestOf(rest.text) });
          save();
        }
        return log({ ...base, moved: rest.moves.length, rested: rest.lines.length, ms: now() - started, result: "saved" });
      }
      // nothing new to rest, but a torn list rests nothing until it reads whole again
      if (rest?.torn) writeRestList(botId, rest.nights);
      if (!asked.flags) return log({ ...base, reason: asked.reason, ms: now() - started, result: "unjudged" });
      // the same moves on the same day get the same id, so two PCs that make them write the same archive
      runId = createHash("sha256").update(JSON.stringify([day(now()), moves.map(({ text }) => text)])).digest("hex").slice(0, 16);
      if (moves.length && !moveOut(botId, raw, revision, runId, moves, now(), deps.tidied)) return again();
    } catch (error) {
      log({ ...base, ms: now() - started, result: "error" });
      console.warn(`[memory-sleep] write failed (${error instanceof Error ? error.name : "error"})`);
      return;
    }
    const after = memoryFileRaw(botId);
    const kept = moves.length
      ? { runId, at: started, beforeBytes: Buffer.byteLength(raw), afterBytes: Buffer.byteLength(after), moves: anchored(raw, moves) }
      : record.run;
    // a night that could not look tries again the same day
    bots.set(botId, { at: started, ...(plan || !deps.restPlan ? { digest: digestOf(after) } : {}), ...(kept ? { run: kept } : {}), ...(!moves.length && record.night ? { night: record.night, older: record.older } : {}) });
    save();
    if (moves.length) {
      deps.changed(botId);
      deps.archived?.(botId, { runId, count: moves.length });
    }
    log({ ...base, moved: moves.length, ms: now() - started, result: moves.length ? "saved" : "none" });
  };

  /** Nights on any PC, including those that only returned notes. */
  const nightsOf = (botId: string): RestNight[] => {
    const { night, run, older = [] } = bots.get(botId) ?? {};
    const own = [...older, ...(night ? [night] : run ? [run] : [])];
    const list = salvageResting(readMemoryTopic(botId, RESTING_FILE) ?? "").nights;
    return [
      ...own.filter(({ runId }) => !list.some((each) => each.runId === runId)).map((each) => ({ at: 0, lines: [], ...each })),
      // Only backNow uses eight hex digits for chat returns. A night uses sixteen.
      ...list.filter((night) => (isNight(night) && ((night.lines.length && !/^[0-9a-f]{8}$/.test(night.runId)) || night.lines.some(({ back }) => !back))) || own.some((each) => each.runId === night.runId)),
    ];
  };

  const latest = (botId: string): MemoryCleanRun | null => {
    load();
    const { night: mine, run } = bots.get(botId) ?? {};
    const nights = nightsOf(botId);
    const newest = nights.at(-1);
    if (!newest) return null;
    const older = nights.filter((each) => each !== newest && each.undoneAt === undefined);
    let night = mine;
    if (newest.runId !== (mine ?? run)?.runId) {
      const [raw, timeline] = [memoryFileRaw(botId), timelineOf(botId)];
      const { moves, returned } = offList(raw, newest);
      const was = newest.undoneAt === undefined ? unwind(raw, { runId: newest.runId, moves, returned }).text : raw;
      const rest = restCounts(newest.lines, timeline, [was, nights.filter((each) => each !== newest)], [raw, nights]);
      night = { runId: newest.runId, at: newest.at, beforeBytes: Buffer.byteLength(was), afterBytes: Buffer.byteLength(raw), moves, returned, rest };
    }
    // a night undone on another PC is undone here
    if (night && newest.undoneAt !== undefined) night = { ...night, undoneAt: newest.undoneAt };
    const last = night ?? run!;
    const count = (why: NightMove["why"]) => last.moves.filter((move) => move.why === why).length;
    return {
      runId: last.runId, at: last.at, files: ["MEMORY.md", DREAMED_FILE], beforeBytes: last.beforeBytes, afterBytes: last.afterBytes,
      merged: count("duplicate"), replaced: count("replaced"), moved: last.moves.length - count("unused"), undoneAt: last.undoneAt ?? null, undoable: last.undoneAt === undefined,
      ...(night ? { rest: night.rest, older: older.map((each) => each.runId) } : {}),
    };
  };

  const undo = (botId: string, runId: string, stopped = false): UndoResult => {
    load();
    const { undoing, ...record } = bots.get(botId) ?? {};
    const { older = [], night: newest, run } = record;
    const own = new Map([...older, ...(newest ? [newest] : run ? [{ returned: [], ...run }] : [])].map((night) => [night.runId, night]));
    const nights = nightsOf(botId);
    if (!nights.length) return { ok: false, error: "no-run" };
    const index = nights.findIndex((night) => night.runId === runId);
    if (index < 0) return { ok: false, error: "not-newest" };
    if (!stopped && nights[index]!.undoneAt !== undefined) return { ok: false, error: "undone" };
    if (!stopped && (running?.botId === botId || deps.busy(botId))) return { ok: false, error: "busy" };
    // what a stop left open ends first, or it would run over this Undo later
    if (!stopped && (record.back || newest?.open || (undoing && undoing !== runId))) return finish(botId) ? undo(botId, runId) : { ok: false, error: "busy" };
    const raw = sleepMemory(botId);
    if (raw === null) return { ok: false, error: "busy" };
    // later nights off, this one undone, later nights on again
    let text = raw;
    const later = nights.slice(index + 1).filter(({ undoneAt }) => undoneAt === undefined).reverse().map((night) => {
      const step = unwind(text, own.get(night.runId) ?? offList(text, night));
      text = step.text;
      return step;
    }).reverse();
    // the list has a corrected note as loading again, and MEMORY.md does not hold its old words
    const listNights = salvageResting(readMemoryTopic(botId, RESTING_FILE) ?? "").nights;
    const listed = standing(listNights);
    const held = raw.split("\n").map(plainLine);
    const said = new Set(savedNotes(botId, raw).all.split("\n").map(restNoteKey));
    const superseded = (note: string) => {
      const line = standingOf(listed, { kind: "note", id: sha8(note) });
      return line !== undefined && !held.includes(note) && (line.back || said.has(restNoteKey(note)));
    };
    // a note it brought back stays when the list has it as loading without this night too
    const without = standing(listNights.map((night) => (night.runId === runId ? { ...night, undoneAt: now() } : night)));
    const night = own.get(runId) ?? offList(text, nights[index]!);
    const back = unwind(text, { ...night, returned: night.returned.filter((line) => !standingOf(without, { kind: "note", id: sha8(line.text) })?.back) }, superseded);
    text = back.text;
    const placed = new Map(later.map(({ again }) => {
      const step = again(text);
      text = step.text;
      return [step.night.runId, step.night] as const;
    }));
    // written down first: a stop after any file below goes on at the next start
    if (!stopped) {
      bots.set(botId, { ...record, undoing: runId });
      if (!save()) {
        bots.set(botId, record);
        return { ok: false, error: "busy" };
      }
    }
    if (text !== raw && saveMemoryFile(botId, text, rawRevision(raw)).conflict) {
      if (!stopped) {
        bots.set(botId, record);
        save();
      }
      return { ok: false, error: "busy" };
    }
    if (text !== raw) deps.tidied?.(botId, raw, text);
    try {
      const path = dreamedPath(botId);
      writeFileAtomic(path, markUndone(readFileSync(path, "utf8"), runId, now()), { mode: 0o600 });
    } catch {
      // the lines are back either way; the heading only says so
    }
    const at = nights[index]!.undoneAt ?? now();
    const list = readMemoryTopic(botId, RESTING_FILE);
    if (list !== null) writeRestList(botId, salvageResting(list).nights.map((night) => (night.runId === runId ? { ...night, undoneAt: at } : night)));
    // the new text is this run's undo, not a change to judge again tonight
    bots.set(botId, { ...record, digest: digestOf(memoryFileRaw(botId)), older: older.filter((night) => night.runId !== runId).map((night) => placed.get(night.runId) ?? night), ...(newest ? { night: { ...newest, ...placed.get(newest.runId), ...(newest.runId === runId ? { undoneAt: at, open: undefined, untold: undefined } : {}) } } : run?.runId === runId ? { run: { ...run, undoneAt: at } } : {}) });
    save();
    if (!stopped) deps.changed(botId);
    return { ok: true, revision: readMemoryFile(botId).revision, restored: back.restored, skipped: back.skipped };
  };

  const pump = () => {
    if (running || disposed) return;
    const botId = queue.shift();
    if (!botId) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort("timeout"), SLEEP_TIMEOUT_MS);
    timer.unref?.();
    const pass = { botId, controller, done: Promise.resolve() };
    running = pass;
    pass.done = run(botId, controller.signal)
      .catch((error) => console.warn(`[memory-sleep] tidy failed (${error instanceof Error ? error.name : "error"})`))
      .finally(() => {
        clearTimeout(timer);
        running = undefined;
        pump();
      });
  };

  // one after another through the queue, so the first quiet spell after an update already looks
  for (const botId of deps.bots()) {
    clearSwaps(workspaceDir(botId));
    arm(botId);
  }
  for (const botId of [...bots.keys()]) {
    try {
      finish(botId);
    } catch (error) {
      console.warn(`[memory-sleep] could not end a stopped night (${error instanceof Error ? error.name : "error"})`);
    }
  }

  return {
    latest,
    undo: (botId, runId) => undo(botId, runId),
    rest(botId, plan, madeAt) {
      load();
      if (!finish(botId)) throw new Error("MEMORY.md changed at the same moment; run it again");
      const raw = sleepMemory(botId);
      if (raw === null) return null;
      const rest = planRest(botId, raw, { plan, before: timelineOf(botId), madeAt }, []);
      if (!rest.lines.length) return null;
      const live = deps.live(botId);
      if (live && !putRest(botId, raw, rawRevision(raw), rest, now())) throw new Error("MEMORY.md changed at the same moment; run it again");
      return { rest: rest.counts, live };
    },
    back(botId, items) {
      load();
      if (!deps.live(botId) || running?.botId === botId || deps.busy(botId)) return false;
      const owed = bots.get(botId)?.back;
      if (!finish(botId)) return false;
      if (owed) deps.changed(botId);
      const raw = sleepMemory(botId);
      if (raw === null) return false;
      const rest = planRest(botId, raw, { plan: { rest: [], back: [...items] }, before: "", madeAt: 0 }, []);
      if (!rest.lines.length) return true;
      const before = bots.get(botId) ?? {};
      const night = backNow(rest.nights, rest.lines, now()).at(-1)!;
      bots.set(botId, { ...before, back: { runId: night.runId, at: night.at, moves: [], returned: rest.returned, open: renderResting([night]) } });
      if (!save()) {
        bots.set(botId, before);
        return false;
      }
      if (!finish(botId)) return false;
      // the returned line is no change to judge again tonight
      const record = bots.get(botId);
      if (record?.digest === digestOf(raw)) {
        bots.set(botId, { ...record, digest: digestOf(rest.text) });
        save();
      }
      deps.changed(botId);
      return true;
    },
    onSettled: (botId) => arm(botId),
    onTurn(botId) {
      if (running?.botId === botId) running.controller.abort("cancelled");
    },
    async idle() {
      while (running) await running.done;
    },
    dispose() {
      disposed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      queue.length = 0;
      ended.abort();
      running?.controller.abort();
    },
  };
}
