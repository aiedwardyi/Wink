import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { appendFile, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { redactRoomMemory } from "./redact.ts";
import { isOpenAsk, type TaskAsk } from "./task-asks.ts";
import type { TaskResumePacket } from "./task-state.ts";
import { DONE_LOG, WORKSPACES_DIR } from "./workspace.ts";

const DROPPED_DIR = join(DATA_DIR, "task-state-dropped");
export const DROPPED_KEEP_MS = 90 * 24 * 60 * 60 * 1000;
const lineSchema = z.object({ at: z.number() });

// normalize's generic redactor keeps prose passwords, and the input and seen asks never went through it
function redacted(ask: TaskAsk): TaskAsk {
  const copy = { ...ask, ask: redactRoomMemory(ask.ask) };
  if (ask.ref) copy.ref = redactRoomMemory(ask.ref);
  if (ask.choices) copy.choices = redactRoomMemory(ask.choices);
  return copy;
}

/** One line per ask `held` had and the saved packet lost, its newest copy by changedAt; `held` runs oldest first. A failed append is reported, never thrown, so the save stands. */
export function logDroppedAsks(saved: TaskResumePacket, ...held: (readonly TaskAsk[] | undefined)[]): void {
  try {
    const kept = new Set(saved.asks?.map((ask) => ask.id));
    const dropped = new Map<string, TaskAsk>();
    for (const ask of held.flatMap((asks) => asks ?? [])) {
      if (!kept.has(ask.id) && ask.changedAt >= (dropped.get(ask.id)?.changedAt ?? 0)) dropped.set(ask.id, ask);
    }
    if (!dropped.size) return;
    const at = Date.now();
    const lines = [...dropped.values()].map((ask) => `${JSON.stringify({ at, botId: saved.botId, threadId: saved.threadId, ask: redacted(ask) })}\n`);
    mkdirSync(DROPPED_DIR, { recursive: true, mode: 0o700 });
    appendFileSync(join(DROPPED_DIR, `${saved.threadId}.jsonl`), lines.join(""), { mode: 0o600 });
  } catch (error) {
    console.error("task state: drop log failed", error);
  }
}

function fresh(line: string, now: number): boolean {
  try {
    const parsed = lineSchema.safeParse(JSON.parse(line));
    return parsed.success && now - parsed.data.at <= DROPPED_KEEP_MS;
  } catch {
    return false;
  }
}

export function sweepDroppedAsks(now = Date.now()): void {
  sweepDoneLogs(now);
  let names: string[];
  try {
    names = readdirSync(DROPPED_DIR).filter((name) => name.endsWith(".jsonl"));
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(DROPPED_DIR, name);
    try {
      const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
      const kept = lines.filter((line) => fresh(line, now));
      if (!kept.length) rmSync(path, { force: true });
      else if (kept.length < lines.length) writeFileAtomic(path, kept.map((line) => `${line}\n`).join(""), { mode: 0o600 });
    } catch (error) {
      console.error("task state: drop log sweep failed", error);
    }
  }
}

const DONE_HEAD = "# Done and dropped\n\n";
const SAID_CHARS = 300;
const doneWrites = new Map<string, Promise<void>>();

const localDay = (at: number) => new Date(at).toLocaleDateString("sv-SE");
const stamp = (at: number) => {
  const date = new Date(at);
  return `${localDay(at)} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
};
const flat = (text: string) => redactRoomMemory(text).replace(/\s+/g, " ").trim();

/** Who wrote the save, and the owner's newest message, looked up only when a line drops something. */
export interface DoneReceipt { writer: string; said?: () => string | undefined }

/** One line per ask this save closed or parked, completed note it added and plan step it newly skipped; `held` are the asks it may have trimmed. */
export function doneLines(before: TaskResumePacket | null | undefined, after: TaskResumePacket, held: readonly TaskAsk[], receipt: DoneReceipt, now = Date.now()): string[] {
  const when = stamp(now);
  // recall withholds a row holding a key-shaped word like a full id, so the ids ride on a receipt line under each entry
  const chat = `chat ${after.threadId.slice(0, 8)}`;
  const by = `\n  - by ${receipt.writer}${after.instructionId ? `, msg ${after.instructionId}` : ""}, chat ${after.threadId}`;
  let said: string | undefined | null = null;
  const why = () => {
    said ??= receipt.said?.();
    return said ? ` — owner's last message: "${flat(said).slice(0, SAID_CHARS)}"` : "";
  };
  const was = new Map((before?.asks ?? []).map((ask) => [ask.id, ask]));
  const latest = new Map<string, TaskAsk>();
  for (const ask of [...held, ...(after.asks ?? [])]) if (ask.changedAt >= (latest.get(ask.id)?.changedAt ?? 0)) latest.set(ask.id, ask);
  const lines: string[] = [];
  for (const ask of latest.values()) {
    const prev = was.get(ask.id);
    const parked = isOpenAsk(ask) && ask.until !== undefined && ask.until > now;
    // a copy the record already held, closed or trimmed, is old news
    const changed = prev ? prev.status !== ask.status || prev.until !== ask.until : ask.changedAt > (before?.updatedAt ?? -1);
    if (ask.kind === "question" || !changed || (isOpenAsk(ask) && !parked)) continue;
    // slashes, not dashes: recall dates a row by the newest date in it, and a return day must not outrank a later close
    const verb = parked ? `parked until ${localDay(ask.until!).replaceAll("-", "/")}` : ask.status;
    lines.push(`- Ask ${ask.id} (${chat}): ${verb} ${when} — ${flat(ask.ask)}${ask.ref ? ` (${flat(ask.ref)})` : ""}${ask.status === "done" ? "" : why()}${by}`);
  }
  const noted = new Set((before?.completed ?? []).map((item) => `${item.at}\0${item.note}`));
  for (const item of after.completed) {
    if (!noted.has(`${item.at}\0${item.note}`)) lines.push(`- Finished ${when} (${chat}) — ${flat(item.note)}${by}`);
  }
  const skipped = new Set((before?.plan ?? []).filter((item) => item.status === "skipped").map((item) => item.step));
  for (const item of after.plan) {
    if (item.status === "skipped" && !skipped.has(item.step)) lines.push(`- Skipped step ${when} (${chat}) — ${flat(item.step)}${why()}${by}`);
  }
  return lines;
}

/** Appends to the bot's memory/done-YYYY-MM.md off the caller's path, in order per file; a failed write is reported, never thrown. */
export function appendDoneLog(botId: string, lines: readonly string[], now = Date.now()): void {
  if (!lines.length) return;
  const dir = join(WORKSPACES_DIR, botId, "memory");
  const path = join(dir, `done-${localDay(now).slice(0, 7)}.md`);
  const queued = (doneWrites.get(path) ?? Promise.resolve()).then(async () => {
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const size = await stat(path).then((file) => file.size, () => 0);
      await appendFile(path, `${size ? "" : DONE_HEAD}${lines.join("\n")}\n`, { mode: 0o600 });
    } catch (error) {
      console.error("task state: done log failed", error);
    }
  });
  doneWrites.set(path, queued);
  void queued.finally(() => {
    if (doneWrites.get(path) === queued) doneWrites.delete(path);
  });
}

/** Test seam: every done-log line already queued is on disk. */
export async function flushDoneLog(): Promise<void> {
  await Promise.all(doneWrites.values());
}

// a month's file goes whole once its last day is past the drop log's keep window, so no line is ever rewritten
function sweepDoneLogs(now: number): void {
  let bots: string[];
  try {
    bots = readdirSync(WORKSPACES_DIR);
  } catch {
    return;
  }
  for (const bot of bots) {
    const dir = join(WORKSPACES_DIR, bot, "memory");
    let names: string[];
    try {
      names = readdirSync(dir).filter((name) => DONE_LOG.test(name));
    } catch {
      continue;
    }
    for (const name of names) {
      const [year, month] = name.slice("done-".length, -".md".length).split("-").map(Number);
      if (now - new Date(year!, month!, 1).getTime() > DROPPED_KEEP_MS) rmSync(join(dir, name), { force: true });
    }
  }
}
