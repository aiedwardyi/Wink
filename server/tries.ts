// Tries: one "expected -> got" row per finished check (Live Verify, a re-run shell command, a PR check), kept in the data folder, never in a bot's folder or notes.
import { rmSync } from "node:fs";
import { appendFile, mkdir, open, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { z } from "zod";

import type { VerifyCardStatus, VerifyErrorCode } from "../shared/live-verify.ts";
import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { redactPreview } from "./tool-detail.ts";
import { cutTries, keepTries, parseTries, parseTry, problemKey, readTries, readTriesFile, TRY_CAP, triesTotals, triesByProblem, type TryKind, type TryProblem, type TryResult } from "./tries-read.ts";

// Not in the bot's folder: Live Verify refuses a site folder that holds any other file.
export const VERIFY_TRIES_DIR = join(DATA_DIR, "verify-tries");
/** Plan steps, apart from the checks: no reader of those counts a step, and steps never push a check out of its capped file. */
export const STEP_TRIES_DIR = join(DATA_DIR, "step-tries");
const KEPT = 500;
const TAIL = 256 * 1024;
// The file may run this far past the cap before it is cut back, so a full file is not rewritten on every try.
const SLACK = 50;
const CHECK_MAX = 60;
const HEAD_MAX = 128 * 1024;

type TryStatus = "completed" | "blocked" | "timeout" | "cancelled";
/** What every source names; Live Verify rows saved before these existed have none, and readers derive them. */
interface TryFacts { project: string; kind: TryKind; check: string; result: TryResult; model: string; evidence: string }
type TryRow = { ts: string; bot: string; chat: string; runId: string; episode: string; try: number; expected: 0 | string; got: number | string | null; fixed: boolean; status: TryStatus; files: string[]; sha?: string } & Partial<TryFacts>;
/** repo: a folder whose git HEAD the row keeps, when it has one; issue: the rule name of the first problem the check found, never page text */
export interface TryEnd { bot: string; chat: string; runId: string; episode: string; status: VerifyCardStatus; errorCode?: VerifyErrorCode; problems?: number; files: string[]; repo?: string; issue?: string }
/** The chat's bound folder (tryProject) and the model that last took its turn. */
type TryContext = (bot: string, chat: string) => { project: string; model: string } | undefined;

const writes = new Map<string, Promise<void>>();
const counts = new Map<string, number>();
// After a cut that could not get under the cap (problems still open), the next waits for SLACK more rows, not one.
const floors = new Map<string, number>();
let context: TryContext | undefined;
let live: ((chat: string) => boolean) | undefined;

export const triesPath = (botId: string) => join(VERIFY_TRIES_DIR, `${botId}.ndjson`);
export const stepTriesPath = (botId: string) => join(STEP_TRIES_DIR, `${botId}.ndjson`);
const hex = (text: string | undefined) => text && /^[0-9a-f]{40,64}$/.test(text) ? text : undefined;

/** How the server names a chat's project and model on Live Verify rows; until it does, they are saved without them. */
export const setTryContext = (next: TryContext | undefined) => { context = next; };

/** Whether a chat still exists; a deleted chat's rows are hidden and cut at the next cut. Until set, every chat is kept. */
export const setTryChats = (next: ((chat: string) => boolean) | undefined) => { live = next; };
const gone = (chat: string) => live ? !live(chat) : false;

/** Removes a bot's tries for good, as its trash is emptied. */
export function removeTries(botId: string): void {
  for (const path of [triesPath(botId), stepTriesPath(botId)]) {
    rmSync(path, { force: true });
    counts.delete(path);
    floors.delete(path);
  }
}

/** A bound folder's identity: its full path, one spelling per folder; "" for none. */
export const tryProject = (folder: string | null | undefined) => !folder ? "" : process.platform === "win32" ? resolve(folder).toLowerCase() : resolve(folder);

/** The project a chat's tries are saved under: its task's folder when it has one, else the bot's. */
export const chatProject = (bot: { cwd?: string }, task: { cwd?: string | null } | undefined) => tryProject(task?.cwd === undefined ? bot.cwd : task.cwd);

// Read from .git, not by running git: a child process would hold the checked folder open on Windows.
async function head(dir: string): Promise<string | undefined> {
  for (let at = dir; ; at = dirname(at)) {
    const dot = join(at, ".git"), info = await stat(dot).catch(() => null);
    if (info) {
      const git = info.isFile() ? resolve(at, (await readFile(dot, "utf8")).replace(/^gitdir:\s*/, "").trim()) : dot;
      const ref = (await readFile(join(git, "HEAD"), "utf8")).trim();
      if (!ref.startsWith("ref: ")) return hex(ref);
      const common = resolve(git, (await readFile(join(git, "commondir"), "utf8").catch(() => ".")).trim()), name = ref.slice(5);
      const loose = (await readFile(join(common, name), "utf8").catch(() => "")).trim();
      return hex(loose || (await readFile(join(common, "packed-refs"), "utf8").catch(() => "")).split("\n").find(line => line.trimEnd().endsWith(` ${name}`))?.split(" ")[0]);
    }
    if (dirname(at) === at) return undefined;
  }
}

const savedRow = z.object({ chat: z.string(), bot: z.string(), episode: z.string(), files: z.array(z.string()), try: z.number().int(), got: z.number().int().nullable() });
const parse = (line: string) => { try { return savedRow.safeParse(JSON.parse(line)).data; } catch { return undefined; } };

async function tail(path: string): Promise<string[]> {
  const file = await open(path, "r").catch(() => null);
  if (!file) return [];
  try {
    const { size } = await file.stat(), start = Math.max(0, size - TAIL), bytes = Buffer.alloc(size - start);
    await file.read(bytes, 0, bytes.length, start);
    return bytes.toString("utf8").split("\n").slice(start ? 1 : 0);
  } finally { await file.close(); }
}

// The file's first line: the totals a cut left there, with the problems it cut.
async function firstLine(path: string): Promise<string> {
  const file = await open(path, "r").catch(() => null);
  if (!file) return "";
  try {
    const bytes = Buffer.alloc(HEAD_MAX), { bytesRead } = await file.read(bytes, 0, HEAD_MAX, 0);
    return bytes.toString("utf8", 0, bytesRead).split("\n")[0]!;
  } finally { await file.close(); }
}

// Only the file's tail, so a restart forgets an episode whose last row is older than TAIL bytes; a problem cut whole carries on from the totals line.
async function recover(path: string, key: string, problem: string): Promise<{ tries: number; open: boolean }> {
  const episode = { tries: 0, open: false };
  let found = false;
  for (const line of await tail(path)) {
    const row = parse(line);
    if (!row || JSON.stringify([row.chat, row.bot, row.episode, row.files]) !== key) continue;
    found = true;
    episode.tries = Math.max(episode.tries, row.try);
    if (row.got !== null) episode.open = row.got > 0;
  }
  if (found) return episode;
  const cut = triesTotals(await firstLine(path)).closed[problem];
  return cut ? { tries: cut[0], open: cut[2] === 1 } : episode;
}

/** A bot's latest tries, oldest first, from the file's tail only. */
export const lastTries = async (botId: string) => parseTries((await tail(triesPath(botId))).join("\n"));

/** A plan step's last try, from its rows or, once they are cut, the totals line; undefined for a step never saved. */
export async function lastStepTry(botId: string, chat: string, episode: string): Promise<{ tries: number; missed: boolean } | undefined> {
  const { rows, totals } = await readTriesFile(stepTriesPath(botId)), mine = rows.filter(row => row.chat === chat && row.episode === episode);
  if (mine.length) return { tries: Math.max(...mine.map(row => row.try)), missed: mine.findLast(row => row.result !== "NO-READING")?.result === "MISS" };
  const cut = totals.closed[problemKey({ kind: "step", chat, episode, files: [] })];
  return cut && { tries: cut[0], missed: cut[1] === "open" };
}

/** Runs after every earlier write to this file, so rows never interleave and a cut never drops a row still being written. */
function queued(path: string, work: () => Promise<void>): Promise<void> {
  const saved = (writes.get(path) ?? Promise.resolve()).then(work);
  const done = saved.catch(() => {});
  writes.set(path, done);
  void done.finally(() => { if (writes.get(path) === done) writes.delete(path); });
  return saved;
}

async function append(path: string, row: TryRow): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await appendFile(path, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  const known = counts.get(path);
  const count = known === undefined ? (await readFile(path, "utf8")).split("\n").filter(line => parseTry(line)).length : known + 1;
  counts.set(path, count);
  if (count <= (floors.get(path) ?? TRY_CAP) + SLACK) return;
  const text = await readFile(path, "utf8"), cut = cutTries(text, TRY_CAP, gone);
  if (cut.text !== text) writeFileAtomic(path, cut.text, { mode: 0o600 });
  counts.set(path, cut.rows);
  floors.set(path, Math.max(TRY_CAP, cut.rows));
}

/** Saves one try after every earlier one for its bot; never throws. */
export function saveTry(row: TryRow, log: (line: string) => void = line => console.log(line)): Promise<void> {
  const path = row.kind === "step" ? stepTriesPath(row.bot) : triesPath(row.bot);
  return queued(path, () => append(path, row))
    .catch(error => log(`Tries: could not save a try for ${row.bot}: ${error instanceof Error ? error.message : String(error)}`));
}

/** A bot's kept tries grouped by problem, newest first. Read-only, for the Timeline. */
export const botTries = async (botId: string): Promise<TryProblem[]> => triesByProblem(
  (await Promise.all([triesPath(botId), stepTriesPath(botId)].map(readTries))).flatMap(rows => keepTries(rows.filter(row => !gone(row.chat)))),
);

export function createTries(log: (line: string) => void = line => console.log(line)) {
  const episodes = new Map<string, { tries: number; open: boolean }>(), seen = new Set<string>();
  return (end: TryEnd): Promise<void> => {
    if (seen.has(end.runId)) return Promise.resolve();
    seen.add(end.runId);
    if (seen.size > KEPT) seen.delete(seen.values().next().value!);
    const status: TryStatus = end.status === "completed" ? "completed" : end.errorCode === "timeout" || end.errorCode === "cancelled" ? end.errorCode : "blocked";
    const got = status === "completed" && end.problems !== undefined ? end.problems : null;
    const key = JSON.stringify([end.chat, end.bot, end.episode, end.files]), ts = new Date().toISOString();
    const path = triesPath(end.bot), about = context?.(end.bot, end.chat);
    const facts: Partial<TryFacts> = about ? {
      project: about.project, kind: "live-verify", check: redactPreview(end.issue?.replace(/\s+/g, " ").trim() ?? "").slice(0, CHECK_MAX).trim() || end.files[0] || "",
      result: got === null ? "NO-READING" : got === 0 ? "HIT" : "MISS", model: about.model, evidence: `verify ${end.runId}`,
    } : {};
    return queued(path, async () => {
      const episode = episodes.get(key) ?? await recover(path, key, problemKey({ kind: "live-verify", chat: end.chat, episode: end.episode, files: end.files }));
      episodes.delete(key);
      episodes.set(key, episode);
      if (episodes.size > KEPT) episodes.delete(episodes.keys().next().value!);
      episode.tries++;
      const fixed = got === 0 && episode.open;
      if (got !== null) episode.open = got > 0;
      const row: TryRow = { ts, bot: end.bot, chat: end.chat, runId: end.runId, episode: end.episode, try: episode.tries, expected: 0, got, fixed, status, files: end.files, ...facts };
      const sha = end.repo ? await head(end.repo).catch(() => undefined) : undefined;
      await append(path, sha ? { ...row, sha } : row);
    }).catch(error => log(`Live Verify: could not save a try for ${end.bot}: ${error instanceof Error ? error.message : String(error)}`));
  };
}
