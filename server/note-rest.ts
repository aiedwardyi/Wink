// memory/resting.md: the choices and small notes that stopped loading with every message, night by night.
// Each stays word for word in decisions.md or dreamed.md; a list that does not read whole rests nothing.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { DATA_DIR } from "./config.ts";
import type { RestItem } from "./note-rest-plan.ts";
import { currentPicks, pickShown, type PickEntry } from "./picks.ts";

export const RESTING_FILE = "resting.md";
/** The list, or a torn copy of it a night set aside. */
export const isRestingFile = (name: string) => /^resting(?:\.conflict-[0-9a-f]{8})?\.md$/.test(name);

/** mark: what a pick said when it was put to rest, as pickMark has it; for a note, the sha8 of the kept line above it. */
export type RestLine = RestItem & { back: boolean; mark: string };
export type RestNight = { runId: string; at: number; undoneAt?: number; lines: RestLine[] };

const HEAD = "# Resting notes\n\nChoices and small notes that no longer load with every message. Nothing is deleted: choices stay in memory/decisions.md, notes in memory/dreamed.md, and recall finds both. Wink writes this file; a choice the user changes loads again by itself.";
const END = "(end of list)";
const TIME = String.raw`(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) UTC`;
const NIGHT = new RegExp(String.raw`^## ${TIME} \(run ([\w-]+)\)(?:, undone ${TIME})?$`);
const LINE = /^- (rests|loads again): (pick|note) (.+?) #([0-9a-f]{8}) \| (.*) \| (go-ahead|small-unused) \| last used (\d{4}-\d{2}-\d{2}|never)$/s;

const sha8 = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 8);
export const plainLine = (line: string) => line.replace(/\r$/, "");
export const lineMark = (line: string | undefined) => (line === undefined ? "00000000" : sha8(plainLine(line)));
const stamp = (at: number) => `${new Date(at).toISOString().slice(0, 19).replace("T", " ")} UTC`;
const timeOf = (text: string) => Date.parse(`${text.replace(" ", "T")}Z`);
const keyOf = ({ kind, id }: Pick<RestLine, "kind" | "id">) => `${kind} ${id}`;
const order = (a: RestNight, b: RestNight) => a.at - b.at || (a.runId < b.runId ? -1 : 1);

/** Changes with every edit of the pick: a new choice, a tweak or a fresh tap. */
export const pickMark = ({ key, picked, tweaks, at }: PickEntry) => sha8(JSON.stringify([key, picked, tweaks, at ?? null]));

const modeFileSchema = z.object({ bots: z.record(z.string(), z.unknown()) });

/** Every bot but one dream-live.json sets to something else than "live"; a file that does not parse may hold such a bot, so then none is. */
export function dreamsLive(botId: string, dataDir = DATA_DIR): boolean {
  try {
    return (modeFileSchema.parse(JSON.parse(readFileSync(join(dataDir, "dream-live.json"), "utf8"))).bots[botId] ?? "live") === "live";
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT";
  }
}

export function renderResting(nights: readonly RestNight[]): string {
  const blocks = [...nights].sort(order).map(({ runId, at, undoneAt, lines }) => [
    `## ${stamp(at)} (run ${runId})${undoneAt === undefined ? "" : `, undone ${stamp(undoneAt)}`}`,
    ...lines.map((line) => `- ${line.back ? "loads again" : "rests"}: ${keyOf(line)} #${line.mark} | ${line.text.replace(/[\r\n]+/g, " ")} | ${line.why} | last used ${line.lastUsed ?? "never"}`),
  ].join("\n"));
  return `${[HEAD, ...blocks, END].join("\n\n")}\n`;
}

/** Every night and item the text still holds; whole: nothing in it is cut or unknown. */
export function salvageResting(text: string): { nights: RestNight[]; whole: boolean } {
  const rows = text.trimEnd().split("\n").map(plainLine);
  let whole = rows[0] === HEAD.split("\n")[0] && rows.at(-1) === END;
  if (rows.at(-1) === END) rows.pop();
  const nights: RestNight[] = [];
  for (const row of rows) {
    const night = NIGHT.exec(row);
    const line = night ? null : LINE.exec(row);
    if (night && !Number.isNaN(timeOf(night[1]!))) {
      nights.push({ runId: night[2]!, at: timeOf(night[1]!), ...(night[3] ? { undoneAt: timeOf(night[3]) } : {}), lines: [] });
    } else if (line && nights.length) {
      const [, verb, kind, id, mark, said, why, used] = line;
      nights.at(-1)!.lines.push({ back: verb !== "rests", kind: kind as RestItem["kind"], id: id!, mark: mark!, text: said!, why: why as RestItem["why"], ...(used === "never" ? {} : { lastUsed: used }) });
    } else if (row.trim() && (nights.length || /^\W*(?:- |## )/.test(row))) whole = false;
  }
  return { nights: nights.sort(order), whole };
}

/** The nights on the list; null for a list that is torn or not one, which rests nothing. */
export function parseResting(text: string): RestNight[] | null {
  const { nights, whole } = salvageResting(text);
  return whole ? nights : null;
}

/** Two PCs' lists as one: every night, every item, and a night either PC undid stays undone. With a torn one it stays torn, as the cut may have taken a line that loads again; an empty one is a list a PC deleted. */
export function mergeResting(a: string, b: string): string {
  const merged = new Map<string, RestNight>();
  const sides = [a, b].filter(Boolean).sort().map(salvageResting);
  for (const night of sides.flatMap(({ nights }) => nights)) {
    const other = merged.get(night.runId);
    const undone = [other?.undoneAt, night.undoneAt].filter((at) => at !== undefined);
    const lines = new Map([...(other?.lines ?? []), ...night.lines].map((line) => [JSON.stringify(line), line]));
    merged.set(night.runId, { runId: night.runId, at: Math.min(other?.at ?? Infinity, night.at), ...(undone.length ? { undoneAt: Math.min(...undone) } : {}), lines: [...lines.values()] });
  }
  const text = renderResting([...merged.values()]);
  return sides.every(({ whole }) => whole) ? text : text.slice(0, -END.length - 1);
}

/** What the list says of each item now, with the newest last use any row names, as two PCs may know different ones. undone: a person undid its return, which answers all that was said before that night. kept: a person put it back by undoing its night, so no later night takes it. */
export function standing(nights: readonly RestNight[]): Map<string, RestLine & { kept?: true }> {
  const map = new Map<string, RestLine & { kept?: true }>();
  const seen = new Map<string, Pick<RestItem, "lastUsed" | "undone">>();
  for (const { at, lines, undoneAt } of nights) for (const line of lines) {
    const known = seen.get(keyOf(line)) ?? {};
    // a clock that ran ahead files a return later than its Undo
    if (line.back && undoneAt !== undefined) known.undone = Math.min(at, undoneAt);
    else if (line.lastUsed && line.lastUsed > (known.lastUsed ?? "")) known.lastUsed = line.lastUsed;
    seen.set(keyOf(line), known);
    if (undoneAt === undefined) map.set(keyOf(line), line.back && map.get(keyOf(line))?.kept ? { ...line, kept: true } : line);
    else if (!line.back && (map.get(keyOf(line))?.back ?? true)) map.set(keyOf(line), { ...line, back: true, kept: true });
  }
  for (const [key, line] of map) map.set(key, { ...line, ...seen.get(key) });
  return map;
}

const asItem = ({ back: _back, mark: _mark, kept: _kept, ...item }: RestLine & { kept?: true }): RestItem => item;

/** The same note whatever day it was noted; every sign counts, as C# is not C++. */
export const restNoteKey = (line: string) => plainLine(line).replace(/\s*\(noted \d{4}-\d{2}-\d{2}\)\s*$/, "").trimEnd();

/** What is on the list and does not load: a choice the person changed does, and a note that is in MEMORY.md again. */
export function restingItems(timeline: string | null, memory: string, nights: readonly RestNight[]): RestItem[] {
  const picks = restingPicks(timeline, nights);
  const loads = new Set(memory.split("\n").map(restNoteKey));
  return [...standing(nights).values()].filter((line) => !line.back && (line.kind === "note" ? !loads.has(restNoteKey(line.text)) : picks.has(line.id))).map(asItem);
}

/** The list is read by time, so a clock set right must not put a new night before an older one. */
export const nextNightAt = (nights: readonly RestNight[], now: number) => Math.max(now, (nights.at(-1)?.at ?? 0) + 1000);

/** The list with these items back, now. */
export const backNow = (nights: readonly RestNight[], lines: readonly RestLine[], now: number): RestNight[] =>
  [...nights, { runId: sha8(JSON.stringify([now, lines.map(keyOf)])), at: nextNightAt(nights, now), lines: lines.map((line) => ({ ...line, back: true })) }];

const GONE = "-gone";
const LOST = "-lost";
/** A night's rows, not ones the sync wrote to set the list right. */
export const isNight = ({ runId }: Pick<RestNight, "runId">) => !runId.endsWith(GONE) && !runId.endsWith(LOST);

/** The notes somebody took out of MEMORY.md since they last rested. */
export function goneNotes(nights: readonly RestNight[]): Map<string, string> {
  const gone = new Map<string, string>();
  for (const { runId, undoneAt, lines } of nights) for (const line of lines) {
    if (runId.endsWith(GONE)) gone.set(keyOf(line), line.text);
    else if (!line.back && undoneAt === undefined) gone.delete(keyOf(line));
  }
  return gone;
}

/** The list where a corrected note is gone for good and one that stayed in MEMORY.md loads. Removing a row alone would let an older copy of the list bring it back. */
export function retireCorrected(text: string, corrected: ReadonlySet<string>, now: number, stayed: ReadonlySet<string> = new Set()): string {
  let nights = parseResting(text);
  if (!nights) return text;
  const gone = goneNotes(nights);
  const notes = [...standing(nights).values()].filter((line) => line.kind === "note");
  const retired = notes.filter((line) => corrected.has(line.text) && !gone.has(keyOf(line)));
  const loaded = notes.filter((line) => !line.back && !corrected.has(line.text) && stayed.has(line.text));
  if (loaded.length) nights = backNow(nights, loaded, now);
  if (retired.length) nights = backNow(nights, retired, now).map((night, i, all) => (i === all.length - 1 ? { ...night, runId: `${night.runId}${GONE}` } : night));
  return retired.length || loaded.length ? renderResting(nights) : text;
}

// What a note is about: its words up to the colon, not a time, a link or a drive.
const topicOf = (text: string) => /^(.+?):(?=\s|$)/.exec(text)?.[1];

/** The list where a note that should load, is in none of these files and was taken out by nobody rests again. A note about the same thing took its place, unless both stand in one of the `copies` the files were made from. */
export function restLost(text: string, files: readonly string[], copies: readonly string[] = []): string {
  const nights = parseResting(text);
  const last = nights?.at(-1);
  if (!nights || !last) return text;
  const gone = goneNotes(nights);
  const rowsOf = (file: string) => file.split("\n").map(restNoteKey);
  const rows = files.flatMap(rowsOf);
  const here = new Set(rows);
  const replaced = (note: string) => {
    const topic = topicOf(note);
    const alike = topic === undefined ? [] : rows.filter((row) => topicOf(row) === topic);
    if (!alike.length) return false;
    const beside = new Set(copies.map(rowsOf).filter((copy) => copy.includes(note)).flat());
    return alike.some((row) => !beside.has(row));
  };
  const lost = [...standing(nights).values()]
    .filter((line) => line.back && line.kind === "note" && !gone.has(keyOf(line)) && !here.has(restNoteKey(line.text)) && !replaced(restNoteKey(line.text)))
    .map(({ kept: _kept, ...line }) => ({ ...line, back: false }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  return lost.length ? renderResting([...nights, { runId: `${sha8(JSON.stringify([last.runId, last.at, lost.map(keyOf)]))}${LOST}`, at: last.at + 1000, lines: lost }]) : text;
}

export const standingOf = (map: ReturnType<typeof standing>, item: Pick<RestLine, "kind" | "id">) => map.get(keyOf(item));

/** The ids of the current picks that do not load. With `delivered`, the text a running session started with, a pick only a night moved stays as that text has it. */
export function restingPicks(timeline: string | null, nights: readonly RestNight[], delivered?: string): Set<string> {
  const map = standing(nights);
  const told = delivered === undefined ? undefined : new Set(delivered.split("\n"));
  return new Set(currentPicks(timeline).filter((entry) => {
    const mark = pickMark(entry);
    if (!told) return map.get(`pick ${entry.id}`)?.back === false && map.get(`pick ${entry.id}`)!.mark === mark;
    return nights.some(({ lines }) => lines.some((line) => !line.back && line.kind === "pick" && line.id === entry.id && line.mark === mark)) && !pickShown(entry, told);
  }).map(({ id }) => id));
}

const CUT = /^\[(\d+) older (?:lines of MEMORY\.md were cut here;|notes? (?:is|are) not shown here\.)/m;

/** The notes a night brought back that load again and `delivered` does not have. */
function returnedNotes(raw: string, nights: readonly RestNight[], delivered: string, load: (raw: string) => { text: string; newest?: string }): Set<string> {
  const told = new Set(delivered.split("\n").map(plainLine));
  const view = load(raw);
  const shown = new Set([view.text, view.newest ?? ""].join("\n").split("\n").map(plainLine));
  return new Set([...standing(nights).values()].filter(({ kind, back, text }) => kind === "note" && back && shown.has(text) && !told.has(text)).map(({ text }) => text));
}

/** What a new chat loads again and a running session, holding `delivered`, keeps out. */
export function returnedItems(raw: string, timeline: string | null, nights: readonly RestNight[], delivered: string, load: (raw: string) => { text: string; newest?: string }): RestItem[] {
  const notes = returnedNotes(raw, nights, delivered, load);
  const away = restingPicks(timeline, nights);
  const held = restingPicks(timeline, nights, delivered);
  return [...standing(nights).values()].filter(({ kind, id, text }) => (kind === "note" ? notes.has(text) : held.has(id) && !away.has(id))).map(asItem);
}

/** MEMORY.md as a running session was told it, but for what a person changed: notes a night moved out stay in, and notes a night brought back stay out. */
export function heldNotes(raw: string, nights: readonly RestNight[], delivered: string, load: (raw: string) => { text: string; newest?: string; cut?: number; hidden?: number }, newestFrom: (rows: string[]) => number): string {
  const notes = [...standing(nights).values()].filter(({ kind }) => kind === "note");
  const resting = new Set(notes.filter(({ back }) => !back).map(({ text }) => text));
  const returned = returnedNotes(raw, nights, delivered, load);
  const told = delivered.split("\n");
  const rows = raw ? raw.split("\n").filter((line) => !returned.has(plainLine(line))) : [];
  const held = new Set(rows.map(plainLine));
  for (const [index, line] of told.entries()) {
    const text = plainLine(line);
    if (!resting.has(text) || held.has(text)) continue;
    let above = index - 1;
    while (above >= 0 && !(told[above]!.trim() && held.has(plainLine(told[above]!)))) above -= 1;
    let at = above < 0 ? 0 : rows.findIndex((row) => plainLine(row) === plainLine(told[above]!)) + 1;
    for (const between of told.slice(above + 1, index)) if (!between.trim() && rows[at] !== undefined && !rows[at]!.trim()) at += 1;
    // Across a hidden middle the next visible line anchors the start of the tail.
    const tail = newestFrom(rows);
    if (at < tail) {
      const next = told.slice(index + 1).find((row) => row.trim() && held.has(plainLine(row)));
      const below = next && rows.findIndex((row) => plainLine(row) === plainLine(next));
      if (below && below > tail) at = below;
    }
    rows.splice(at, 0, line);
    // The next prompt block contributes its own blank line.
    if (!raw && told[index + 1] === "" && !told[index + 2]) rows.push("");
    held.add(text);
  }
  // a note that left the cut middle was never told, but the count of what was cut there was
  const cut = Number(CUT.exec(delivered)?.[1] ?? 0);
  const cutOf = (lines: string[]) => {
    const { cut, hidden } = load(lines.join("\n"));
    return hidden ?? cut ?? 0;
  };
  const unseen = cut ? [...resting].filter((text) => !held.has(text)).reverse() : [];
  const full = [...rows];
  const middle = newestFrom(rows);
  while (cutOf(full) !== cut && unseen.length) full.splice(middle, 0, unseen.shift()!);
  return (cutOf(full) === cut ? full : rows).join("\n");
}
