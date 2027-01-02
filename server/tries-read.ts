// Reading tries: one row's facts (older Live Verify rows derive theirs), the rows a bot keeps, its problems newest first, and the summary the eval loop reads.
// A cut drops whole solved problems, oldest first, and adds what they counted to the totals line at the top of the file, so the summary never depends on which rows are left.
import { readFile } from "node:fs/promises";

import { z } from "zod";

export const TRY_CAP = 200;
/** Past this many rows the oldest problems go whole even while open, so a file of problems never solved still stays small. */
const TRY_CEILING = TRY_CAP * 4;
/** Dropped problems remembered, so a later row of one continues it instead of opening a new one. */
const CLOSED_KEPT = 500;
const MISSES_KEPT = 100;
const KINDS = ["live-verify", "test", "pr", "step"] as const;
const RESULTS = ["HIT", "MISS", "NO-READING"] as const;
const FIX = ["none", "open", "done"] as const;
export type TryKind = (typeof KINDS)[number];
export type TryResult = (typeof RESULTS)[number];
/** none: no failure seen yet; open: a failure waits for its first fix; done: the first fix is counted. */
type FixState = (typeof FIX)[number];

const savedRow = z.object({
  ts: z.string(), bot: z.string(), chat: z.string(), runId: z.string(), episode: z.string(), try: z.number().int(),
  expected: z.union([z.literal(0), z.string()]), got: z.union([z.number().int(), z.string(), z.null()]),
  fixed: z.boolean(), status: z.string(), files: z.array(z.string()), sha: z.string().optional(),
  project: z.string().optional(), kind: z.enum(KINDS).optional(), check: z.string().optional(), result: z.enum(RESULTS).optional(),
  model: z.string().optional(), evidence: z.string().optional(),
});
export type SavedTry = z.infer<typeof savedRow> & { kind: TryKind; check: string; result: TryResult };

const count = z.number().int().nonnegative();
const totalsSchema = z.object({
  tries: count, hit: count, miss: count, noReading: count, problems: count, fixes: count, worked: count,
  misses: z.array(z.object({ kind: z.enum(KINDS), check: z.string(), misses: count })),
  /** problem key -> [its last try, its first-fix state, 1 while its last reading failed] */
  closed: z.record(z.string(), z.tuple([count, z.enum(FIX), z.union([z.literal(0), z.literal(1)])])),
});
/** What every problem cut from the file counted, kept in the file's first line. */
export type TryTotals = z.infer<typeof totalsSchema>;
const totalsLine = z.object({ totals: totalsSchema });
const NO_TOTALS: TryTotals = { tries: 0, hit: 0, miss: 0, noReading: 0, problems: 0, fixes: 0, worked: 0, misses: [], closed: {} };

/** One saved line, or undefined when it is not a try. */
export function parseTry(line: string): SavedTry | undefined {
  let row;
  try { row = savedRow.safeParse(JSON.parse(line)).data; } catch { return undefined; }
  if (!row) return undefined;
  const result = row.result ?? (row.got === null ? "NO-READING" : row.got === 0 || row.got === "pass" ? "HIT" : "MISS");
  return { ...row, kind: row.kind ?? "live-verify", check: row.check ?? row.files[0] ?? "", result };
}

function parseTotals(line: string | undefined): TryTotals | undefined {
  if (!line?.startsWith('{"totals"')) return undefined;
  try { return totalsLine.safeParse(JSON.parse(line)).data?.totals; } catch { return undefined; }
}

/** The totals line a cut left at the top of a file, or none counted yet. */
export const triesTotals = (line: string | undefined): TryTotals => parseTotals(line?.trim()) ?? NO_TOTALS;

export const parseTries = (text: string) => text.split("\n").map(parseTry).filter(row => row !== undefined);

export const readTries = async (path: string) => parseTries(await readFile(path, "utf8").catch(() => ""));

/** A bot's file: its rows and what the problems cut from it counted. */
export async function readTriesFile(path: string): Promise<{ rows: SavedTry[]; totals: TryTotals }> {
  const text = await readFile(path, "utf8").catch(() => "");
  return { rows: parseTries(text), totals: triesTotals(text.slice(0, text.indexOf("\n") + 1 || undefined)) };
}

/** The problem a row works on: Live Verify keys it by its page too, since one turn can check two pages. */
export const problemKey = (row: Pick<SavedTry, "kind" | "chat" | "episode" | "files">) =>
  JSON.stringify(row.kind === "live-verify" ? [row.kind, row.chat, row.episode, row.files[0] ?? ""] : [row.kind, row.chat, row.episode]);

function byProblem(rows: SavedTry[]): Map<string, SavedTry[]> {
  const groups = new Map<string, SavedTry[]>();
  for (const row of rows) {
    const key = problemKey(row), group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

/** Solved: its last reading passed, or it never had one. A plan step is ended whatever it showed. */
const solved = (group: SavedTry[]) => {
  const last = group.findLast(row => row.got !== null);
  return !last || last.kind === "step" || last.got === 0 || last.got === "pass";
};

/** Problems to cut, by key: a gone chat's, then whole solved problems, oldest first, until the rest fits the cap; past the ceiling the oldest of any. */
function toDrop(rows: SavedTry[], cap: number, gone?: (chat: string) => boolean): Set<string> {
  const groups = [...byProblem(rows)].sort(([, a], [, b]) => rows.lastIndexOf(a.at(-1)!) - rows.lastIndexOf(b.at(-1)!));
  const drop = new Set<string>();
  let left = rows.length;
  const cut = (key: string, group: SavedTry[]) => { drop.add(key); left -= group.length; };
  for (const [key, group] of groups) if (gone?.(group[0]!.chat)) cut(key, group);
  for (const [key, group] of groups) if (left > cap && !drop.has(key) && solved(group)) cut(key, group);
  if (left > TRY_CEILING) for (const [key, group] of groups) if (left > cap && !drop.has(key)) cut(key, group);
  return drop;
}

/** The rows a bot keeps, in saved order: past the cap whole solved problems go, oldest first; past the ceiling the oldest of any. */
export function keepTries(rows: SavedTry[], cap = TRY_CAP): SavedTry[] {
  if (rows.length <= cap) return rows;
  const drop = toDrop(rows, cap);
  return drop.size ? rows.filter(row => !drop.has(problemKey(row))) : rows;
}

export interface TryProblem { key: string; kind: TryKind; check: string; chat: string; project?: string; episode: string; result: TryResult; at: string; tries: SavedTry[] }

/** Tries grouped by the problem they worked on, newest problem first; each problem's tries newest first, named by its first check. */
export function triesByProblem(rows: SavedTry[]): TryProblem[] {
  return [...byProblem(rows).values()].map(group => {
    const tries = group.toSorted((a, b) => b.ts.localeCompare(a.ts) || b.try - a.try), first = tries.at(-1)!;
    return { key: problemKey(first), kind: first.kind, check: first.check, chat: first.chat, ...first.project === undefined ? {} : { project: first.project }, episode: first.episode, result: tries[0]!.result, at: tries[0]!.ts, tries };
  }).sort((a, b) => b.at.localeCompare(a.at));
}

// A command's opening failure is no row, so its first reading is the first fix; a Live Verify or PR problem opens with its first MISS.
// A problem cut earlier carries on from the state it was cut in.
interface FirstFix { fix?: SavedTry; state: FixState }
function firstFix(oldestFirst: SavedTry[], was: FixState | undefined): FirstFix {
  if (was === "done") return { state: "done" };
  const read = oldestFirst.filter(row => row.result !== "NO-READING");
  if (oldestFirst[0]?.kind === "test") return read[0] ? { fix: read[0], state: "done" } : { state: was ?? "none" };
  const opened = was === "open" ? -1 : read.findIndex(row => row.result === "MISS");
  if (was !== "open" && opened < 0) return { state: was ?? "none" };
  const fix = read[opened + 1];
  return fix ? { fix, state: "done" } : { state: "open" };
}

interface Tally { totals: TryTotals; states: Map<string, FixState> }

/** What these rows count, given the problems cut before them. */
function tally(rows: SavedTry[], closed: TryTotals["closed"]): Tally {
  const totals: TryTotals = { ...NO_TOTALS, misses: [], closed: {} }, states = new Map<string, FixState>(), misses = new Map<string, TryTotals["misses"][number]>();
  for (const row of rows) {
    totals.tries++;
    if (row.result === "HIT") totals.hit++;
    else if (row.result === "MISS") totals.miss++;
    else totals.noReading++;
    if (row.result !== "MISS") continue;
    const key = JSON.stringify([row.kind, row.check]), seen = misses.get(key) ?? { kind: row.kind, check: row.check, misses: 0 };
    seen.misses++;
    misses.set(key, seen);
  }
  for (const [key, group] of byProblem(rows)) {
    const was = closed[key]?.[1];
    if (!was) totals.problems++;
    const { fix, state } = firstFix(group, was);
    states.set(key, state);
    if (!fix) continue;
    totals.fixes++;
    if (fix.result === "HIT") totals.worked++;
  }
  totals.misses = [...misses.values()];
  return { totals, states };
}

function addTotals(a: TryTotals, b: TryTotals): TryTotals {
  const misses = new Map(a.misses.map(row => [JSON.stringify([row.kind, row.check]), { ...row }]));
  for (const row of b.misses) {
    const key = JSON.stringify([row.kind, row.check]), seen = misses.get(key);
    if (seen) seen.misses += row.misses;
    else misses.set(key, { ...row });
  }
  return {
    tries: a.tries + b.tries, hit: a.hit + b.hit, miss: a.miss + b.miss, noReading: a.noReading + b.noReading,
    problems: a.problems + b.problems, fixes: a.fixes + b.fixes, worked: a.worked + b.worked,
    misses: [...misses.values()].sort((x, y) => y.misses - x.misses).slice(0, MISSES_KEPT), closed: a.closed,
  };
}

/** A bot's file cut back under the cap: the rows left and the totals line that now counts the problems cut. A gone chat's rows are cut whole, its misses' names with them. */
interface Cut { text: string; rows: number }
export function cutTries(text: string, cap = TRY_CAP, gone?: (chat: string) => boolean): Cut {
  const lines = text.split("\n").filter(Boolean), before = parseTotals(lines[0]) ?? NO_TOTALS;
  const parsed = lines.map(parseTry), rows = parsed.filter(row => row !== undefined), drop = toDrop(rows, cap, gone);
  if (!drop.size) return { text, rows: rows.length };
  const dropped = rows.filter(row => drop.has(problemKey(row))), { totals, states } = tally(dropped, before.closed);
  const closed = { ...before.closed };
  for (const [key, group] of byProblem(dropped)) {
    const tries = Math.max(closed[key]?.[0] ?? 0, ...group.map(row => row.try));
    delete closed[key];
    if (!gone?.(group[0]!.chat)) closed[key] = [tries, states.get(key)!, solved(group) ? 0 : 1];
  }
  const kept = Object.entries(closed).slice(-CLOSED_KEPT);
  const named = { ...totals, misses: totals.misses.filter(row => !dropped.some(each => gone?.(each.chat) && each.kind === row.kind && each.check === row.check)) };
  const next = { ...addTotals(before, named), closed: Object.fromEntries(kept) };
  const left = lines.filter((_, i) => parsed[i] && !drop.has(problemKey(parsed[i])));
  return { text: [JSON.stringify({ totals: next }), ...left].map(line => `${line}\n`).join(""), rows: left.length };
}

/** A bot's summary: the rows in its file plus what the problems cut from it counted. */
export function triesSummary(rows: SavedTry[], cut: TryTotals = NO_TOTALS) {
  const all = addTotals(cut, tally(rows, cut.closed).totals);
  return {
    tries: all.tries, hit: all.hit, miss: all.miss, noReading: all.noReading, problems: all.problems,
    firstTry: { fixes: all.fixes, worked: all.worked, rate: all.fixes ? Math.round(all.worked / all.fixes * 100) / 100 : null },
    repeatedMisses: all.misses.filter(row => row.misses > 1).slice(0, 5),
  };
}
