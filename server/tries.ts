// Live Verify tries: one "expected -> got" row per finished check, kept in the data folder, never in a bot's folder or notes.
import { appendFile, mkdir, open, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { z } from "zod";

import type { VerifyCardStatus, VerifyErrorCode } from "../shared/live-verify.ts";
import { DATA_DIR } from "./config.ts";

// Not in the bot's folder: Live Verify refuses a site folder that holds any other file.
export const VERIFY_TRIES_DIR = join(DATA_DIR, "verify-tries");
const KEPT = 500;
const TAIL = 256 * 1024;

export type TryStatus = "completed" | "blocked" | "timeout" | "cancelled";
export interface TryRow { ts: string; bot: string; chat: string; runId: string; episode: string; try: number; expected: 0; got: number | null; fixed: boolean; status: TryStatus; files: string[]; sha?: string }
/** repo: a folder whose git HEAD the row keeps, when it has one */
export interface TryEnd { bot: string; chat: string; runId: string; episode: string; status: VerifyCardStatus; errorCode?: VerifyErrorCode; problems?: number; files: string[]; repo?: string }

const writes = new Map<string, Promise<void>>();

export const triesPath = (botId: string) => join(VERIFY_TRIES_DIR, `${botId}.ndjson`);
const hex = (text: string | undefined) => text && /^[0-9a-f]{40,64}$/.test(text) ? text : undefined;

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

// Only the file's tail, so a restart forgets an episode whose last row is older than TAIL bytes.
async function recover(path: string, key: string): Promise<{ tries: number; open: boolean }> {
  const episode = { tries: 0, open: false }, file = await open(path, "r").catch(() => null);
  if (!file) return episode;
  try {
    const { size } = await file.stat(), start = Math.max(0, size - TAIL), bytes = Buffer.alloc(size - start);
    await file.read(bytes, 0, bytes.length, start);
    for (const line of bytes.toString("utf8").split("\n").slice(start ? 1 : 0)) {
      const row = parse(line);
      if (!row || JSON.stringify([row.chat, row.bot, row.episode, row.files]) !== key) continue;
      episode.tries = Math.max(episode.tries, row.try);
      if (row.got !== null) episode.open = row.got > 0;
    }
  } finally { await file.close(); }
  return episode;
}

export function createTries(log: (line: string) => void = line => console.log(line)) {
  const episodes = new Map<string, { tries: number; open: boolean }>(), seen = new Set<string>();
  return (end: TryEnd): Promise<void> => {
    if (seen.has(end.runId)) return Promise.resolve();
    seen.add(end.runId);
    if (seen.size > KEPT) seen.delete(seen.values().next().value!);
    const status: TryStatus = end.status === "completed" ? "completed" : end.errorCode === "timeout" || end.errorCode === "cancelled" ? end.errorCode : "blocked";
    const got = status === "completed" && end.problems !== undefined ? end.problems : null;
    const key = JSON.stringify([end.chat, end.bot, end.episode, end.files]), ts = new Date().toISOString();
    const path = triesPath(end.bot);
    const saved = (writes.get(path) ?? Promise.resolve()).then(async () => {
      const episode = episodes.get(key) ?? await recover(path, key);
      episodes.delete(key);
      episodes.set(key, episode);
      if (episodes.size > KEPT) episodes.delete(episodes.keys().next().value!);
      episode.tries++;
      const fixed = got === 0 && episode.open;
      if (got !== null) episode.open = got > 0;
      const row: TryRow = { ts, bot: end.bot, chat: end.chat, runId: end.runId, episode: end.episode, try: episode.tries, expected: 0, got, fixed, status, files: end.files };
      const sha = end.repo ? await head(end.repo).catch(() => undefined) : undefined;
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await appendFile(path, `${JSON.stringify(sha ? { ...row, sha } : row)}\n`, { mode: 0o600 });
    }).catch(error => log(`Live Verify: could not save a try for ${end.bot}: ${error instanceof Error ? error.message : String(error)}`));
    writes.set(path, saved);
    void saved.finally(() => { if (writes.get(path) === saved) writes.delete(path); });
    return saved;
  };
}
