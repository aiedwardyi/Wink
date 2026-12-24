// Runs the night's look at notes over past days on a copy of a bot's folder, prints what would rest and changes nothing in it.
// node --experimental-strip-types scripts/dream-use.ts --bot <folder copy> --thread <id>[,<id>] --days N --db <messages.db> --out <file>
//   [--memory <dir>] keeps what the look learned, so a second run goes on from there
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";

import type { NoteGenerator } from "../server/memory-pass.ts";
import { restPlan, type RestDeps, type RestItem } from "../server/note-rest-plan.ts";
import { chatRows, dayOf, firstChatAt, itemKey, loadedItems } from "../server/note-use.ts";
import { parseTimeline, picksBlock, renderTimeline } from "../server/picks.ts";
import { NIGHT_CAP } from "./dream-ledger.ts";

const MODEL = "claude-haiku-5-5";
const CALL_MS = 420_000;

/** One morning of the replay: what its plan changed, what rests after it and the bytes that load without and with the list. */
export type Night = { morning: string; ok: boolean; rest: RestItem[]; back: RestItem[]; resting: RestItem[]; before: number; after: number; tokens: number };

/** The files as they stood at the end of a day, as far as their own dates say. */
export function asOf(memory: string, decisions: string, day: string): { memory: string; decisions: string } {
  const later = new Set(loadedItems(memory, "", day).filter((item) => (item.day ?? "") > day).map(({ text }) => text));
  const { head, entries } = parseTimeline(decisions);
  const past = entries.filter(({ id }) => id.slice(0, 10) <= day).map((entry) => {
    const kept = { ...entry, tweaks: entry.tweaks.filter(({ at }) => at.slice(0, 10) <= day) };
    if (kept.replacedBy && kept.replacedBy.slice(0, 10) > day) delete kept.replacedBy;
    return kept;
  });
  return { memory: memory.split("\n").filter((line) => !later.has(line.replace(/\r$/, ""))).join("\n"), decisions: decisions && renderTimeline({ head, entries: past }) };
}

function awakeNotes(memory: string, resting: readonly RestItem[]): string {
  const lines = new Set(resting.filter(({ kind }) => kind === "note").map(({ text }) => text));
  return memory.split("\n").filter((line) => !lines.has(line.replace(/\r$/, ""))).join("\n");
}

/** Bytes of notes and choices that load, with the items on the list left out. */
export function loadBytes(memory: string, decisions: string, resting: readonly RestItem[], now: number): number {
  const out = new Set(resting.map(itemKey));
  const { head, entries } = parseTimeline(decisions);
  const notes = awakeNotes(memory, resting);
  return Buffer.byteLength(notes) + Buffer.byteLength(picksBlock(renderTimeline({ head, entries: entries.filter(({ id }) => !out.has(itemKey({ kind: "pick", id }))) }), Infinity, now));
}

export type Replay = Pick<RestDeps, "rows" | "since" | "generate"> & {
  bot: string;
  memory: string;
  decisions: string;
  /** when MEMORY.md was last saved: the age of a note that names no day */
  changed: number;
  /** a folder of its own for the files of each day and what the look learned */
  work: string;
  now: number;
  days: number;
  spent(): number;
  onNight?(night: Night): void;
};

/** The night's own code, morning by morning over the last days. */
export async function replay(run: Replay): Promise<Night[]> {
  const folder = join(run.work, "folder");
  mkdirSync(join(folder, "memory"), { recursive: true });
  const nights: Night[] = [];
  let resting: RestItem[] = [];
  for (let back = run.days - 1; back >= 0; back -= 1) {
    const date = new Date(run.now);
    date.setDate(date.getDate() - back);
    date.setHours(4, 0, 0, 0);
    const now = date.getTime();
    date.setDate(date.getDate() - 1);
    const files = asOf(run.memory, run.decisions, dayOf(date.getTime()));
    writeFileSync(join(folder, "MEMORY.md"), awakeNotes(files.memory, resting));
    utimesSync(join(folder, "MEMORY.md"), new Date(run.changed), new Date(run.changed));
    writeFileSync(join(folder, "memory", "decisions.md"), files.decisions);
    const started = run.spent();
    // a choice replaced since then no longer loads, whatever the list says
    const live = new Set(loadedItems(files.memory, files.decisions, dayOf(now)).map(itemKey));
    resting = resting.filter((item) => live.has(itemKey(item)));
    const plan = await restPlan(run.bot, { ...run, folder: () => folder, dataDir: run.work, resting: () => resting, now: () => now });
    const returned = new Set(plan?.back.map(itemKey));
    resting = [...resting.filter((item) => !returned.has(itemKey(item))), ...(plan?.rest ?? [])];
    const night: Night = {
      morning: dayOf(now), ok: plan !== null, rest: plan?.rest ?? [], back: plan?.back ?? [], resting,
      before: loadBytes(files.memory, files.decisions, [], now), after: loadBytes(files.memory, files.decisions, resting, now), tokens: run.spent() - started,
    };
    nights.push(night);
    run.onNight?.(night);
  }
  return nights;
}

const replySchema = z.object({ result: z.string(), is_error: z.boolean().optional(), usage: z.object({ input_tokens: z.number(), output_tokens: z.number(), cache_read_input_tokens: z.number().default(0), cache_creation_input_tokens: z.number().default(0) }) });

/** The small model through the signed-in CLI, as the app's helper runs it. */
export function cliGenerator(cwd: string, onTokens: (tokens: number) => void, model = MODEL, effort = "low"): NoteGenerator {
  return (prompt, signal) => new Promise((done, fail) => {
    const cli = process.env.CLAUDE_CLI ?? "claude";
    const [command, lead] = /\.[cm]?js$/i.test(cli) ? [process.execPath, [cli]] : [cli, []];
    const child = spawn(command, [...lead, "-p", "--safe-mode", "--model", model, "--effort", effort, "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--output-format", "json"], { cwd, signal, windowsHide: true, timeout: CALL_MS, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    child.on("error", fail);
    child.on("close", (code) => {
      try {
        const { result, is_error, usage } = replySchema.parse(JSON.parse(out));
        onTokens(usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens + usage.output_tokens);
        if (is_error) throw new Error("the model answered with an error");
        done(result);
      } catch (error) {
        fail(code ? new Error(`claude exited ${code}`) : error);
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(prompt);
  });
}

async function main() {
  const { values } = parseArgs({ options: { bot: { type: "string" }, thread: { type: "string" }, days: { type: "string" }, db: { type: "string" }, out: { type: "string" }, memory: { type: "string" } } });
  const days = Number(values.days);
  if (!values.bot || !values.thread || !values.db || !values.out || !Number.isInteger(days) || days < 1) throw new Error("usage: node --experimental-strip-types scripts/dream-use.ts --bot <folder copy> --thread <id>[,<id>] --days N --db <messages.db> --out <file> [--memory <dir>]");
  const notes = join(values.bot, "MEMORY.md");
  const picks = join(values.bot, "memory", "decisions.md");
  const threads = values.thread.split(",");
  const db = new DatabaseSync(values.db, { readOnly: true });
  const work = mkdtempSync(join(tmpdir(), "dream-use-"));
  const bot = basename(resolve(values.bot));
  if (values.memory && existsSync(join(values.memory, "note-use"))) cpSync(join(values.memory, "note-use"), join(work, "note-use"), { recursive: true });
  let tokens = 0;
  try {
    const nights = await replay({
      bot, memory: readFileSync(notes, "utf8"), decisions: existsSync(picks) ? readFileSync(picks, "utf8") : "", changed: statSync(notes).mtimeMs, work, now: Date.now(), days,
      rows: (_bot, from, to) => chatRows(db, threads, from, to),
      since: () => firstChatAt(db, threads),
      generate: cliGenerator(work, (used) => (tokens += used)),
      spent: () => tokens,
      onNight: ({ morning, ok, rest, back, resting, before, after, tokens: used }) =>
        console.log(`${morning} ${ok ? "" : "could not look, "}rest +${rest.length} back ${back.length}, on the list ${resting.length}, KB ${(before / 1000).toFixed(1)} to ${(after / 1000).toFixed(1)}, tokens ${used}${used > NIGHT_CAP ? " (over a night's cap)" : ""}`),
    });
    const last = nights.at(-1)!;
    for (const item of last.resting) console.log(`- ${item.why} | ${item.kind} ${item.id} | ${item.lastUsed ?? "never used"} | ${item.text}`);
    writeFileSync(values.out, `${JSON.stringify({ rest: last.resting, back: [] }, null, 1)}\n`);
    if (values.memory) cpSync(join(work, "note-use"), join(values.memory, "note-use"), { recursive: true });
  } finally {
    db.close();
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
