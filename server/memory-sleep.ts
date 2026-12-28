// The idle night ("sleep"): once a bot has been quiet a while, choices nobody used stop loading and those a day needed load again.
// It writes only memory/resting.md and its own state. MEMORY.md changes here only when a person presses Undo on a night an older version ran.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { DREAMED_FILE, putBack } from "./dream-archive.ts";
import type { DreamAsks } from "./dream-live.ts";
import { cleanerSkip, sha8 } from "./memory-clean.ts";
import { pendingRows, secretLike } from "./memory-pass.ts";
import { worksBy, type RestItem, type RestPlan } from "./note-rest-plan.ts";
import { backNow, idleRows, isNight, lineMark, listedAsResting, nextNightAt, pickMark, readPicks, renderResting, RESTING_FILE, restingItems, restingPicks, restNoteKey, salvageResting, standing, standingOf, staysAwake, type RestLine, type RestNight } from "./note-rest.ts";
import { pickOutcome, savePickResult, type ResultReader } from "./pick-results.ts";
import type { Message } from "./store.ts";
import { parseTimeline, PICKS_FILE, picksBlock, pickStamp, renderTimeline, touchedAt, type PickEntry } from "./picks.ts";
import { redactRoomMemory } from "./redact.ts";
import { clearSwaps, loadedMemory, MEMORY_SEED, memoryFileRaw, rawRevision, readMemoryFile, readMemoryTopic, savedNotes, saveMemoryFile, shownMemory, workspaceDir } from "./workspace.ts";

export const SLEEP_IDLE_MS = 30 * 60_000;
export const SLEEP_GAP_MS = 6 * 60 * 60_000;
const SLEEP_TIMEOUT_MS = 120_000;
const STATE_FILE = "memory-sleep.json";

const movedSchema = z.object({ text: z.string(), why: z.enum(["duplicate", "replaced", "expired"]), after: z.string().nullable() });
const runSchema = z.object({ runId: z.string(), at: z.number(), beforeBytes: z.number(), afterBytes: z.number(), moves: z.array(movedSchema), undoneAt: z.number().optional() });
// day: the last one with a finished night; untold: a night whose line in the chat is not said yet; run: the last tidy of a version before 1.0.354, which is on no list
const botStateSchema = z.object({ day: z.string().optional(), at: z.number().optional(), untold: z.string().optional(), run: runSchema.optional().catch(undefined) });
const stateSchema = z.object({ bots: z.record(z.string(), botStateSchema) });

type BotState = z.infer<typeof botStateSchema>;
type RestRow = { text: string | null; kind: "go-ahead" | "choice" | "note" };
/** What a night rests and brings back, with the bytes of notes and choices that load before and after it. */
export type RestCounts = {
  goAheads: number; choices: number; notes: number; back: number; beforeBytes: number; afterBytes: number; kept?: number;
  items: (RestRow & { back: boolean })[];
};
type UndoResult = { ok: true; revision: string; restored: number; skipped: number } | { ok: false; error: "no-run" | "not-newest" | "undone" | "busy" };
type MemoryCleanRun = {
  runId: string; at: number; files: string[]; beforeBytes: number; afterBytes: number; merged: number; replaced: number; moved: number; undoneAt: number | null; undoable: boolean; rest?: RestCounts; older?: string[];
  /** the choices that rest now, whatever night put them there */
  resting?: RestRow[];
  /** the lines each night of an older version still has out of the notes, and the choices its Undo loads again with them */
  movedOut?: { runId: string; at: number; items: RestRow[]; choices: number }[];
};

interface SleepLog {
  botId: string;
  rested?: number;
  ms: number;
  result: "saved" | "none" | "conflict" | "error" | "timeout" | "cancelled" | "dry";
  mode?: "dry";
  closes?: number;
  asked?: number;
  fellOut?: number;
  threads?: number;
  skipped?: number;
  unchecked?: number;
}

export interface MemorySleepDeps {
  dataDir: string;
  /** Every bot at boot, so a night owed before a restart still runs. */
  bots(): string[];
  /** Dreaming's mode, read again just before the list is written: every bot not set to live dreams dry. */
  live(botId: string): boolean;
  /** The bot's Auto notes switch, read live; false on a PC that does not tidy this bot. */
  enabled(botId: string): boolean;
  /** Auto Notes alone, as the prompt asks it: another PC may run the nights. Without it, `enabled`. */
  notesOn?(botId: string): boolean;
  /** Any turn of the bot running. */
  busy(botId: string): boolean;
  /** What rests or the dry plan changed on disk, so an open Memory page reloads it. */
  changed(botId: string): void;
  /** An Undo saved MEMORY.md as `after`, for memory sync to rank. */
  tidied?(botId: string, before: string, after: string): void;
  /** A live run changed what rests: the bot's morning line. */
  archived?(botId: string, run: { runId: string; count: number; rest?: Omit<RestCounts, "items"> }): void;
  /** Whether the bot's chats have the line of this run already: a stop can fall between the line and the record of it. */
  told?(botId: string, runId: string): boolean;
  /** Name and task of each routine the bot runs. */
  routines?(botId: string): string[];
  /** What to rest tonight and what to load again; null when it could not look, and then nothing rests or comes back. */
  restPlan?(botId: string, signal: AbortSignal): Promise<RestPlan | null>;
  pickResults?: { messages(threadId: string): readonly Message[]; read: ResultReader };
  /** Dreaming (dream-live.ts): a dry bot's pass plans its asks and choices and writes nothing else. */
  dream?: {
    asks(botId: string, signal: AbortSignal): Promise<DreamAsks | null>;
    plan(botId: string, at: number, asks: DreamAsks, rest?: RestCounts): void;
  };
  now?(): number;
}

export interface MemorySleep {
  /** Call when any turn of the bot settles: the night waits for SLEEP_IDLE_MS of quiet. */
  onSettled(botId: string): void;
  /** Call when any turn of the bot starts: a dry pass still checking its asks stops. */
  onTurn(botId: string): void;
  /** The newest live run, as the Memory row and the morning line read it. */
  latest(botId: string): MemoryCleanRun | null;
  /** Loads what the run rested again, but for what a later night took; a line an older version moved out goes back into MEMORY.md once. */
  undo(botId: string, runId: string): UndoResult;
  /** Puts a plan made at `madeAt` in as a night would; for a bot that is not live, only says what it would do. Null when nothing in it applies. */
  rest(botId: string, plan: RestPlan, madeAt: number): { rest: RestCounts; live: boolean } | null;
  /** Closes the rows of choices that load anyway or that a routine works by, or they would drop out again with no night looking at them. */
  wake(botId: string): void;
  /** Takes items off a live bot's rest list between two nights; the last night keeps its Undo. False when it cannot now. */
  back(botId: string, items: readonly RestItem[]): boolean;
  idle(): Promise<void>;
  dispose(): void;
}

const BULLET = /^[-*+]\s+\S/;
const day = (now: number) => pickStamp(now).slice(0, 10);
const lead = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase().slice(0, 20);

/** A timeline that cannot be read has no pick to rest. */
function timelineOf(botId: string): string {
  try {
    return readMemoryTopic(botId, PICKS_FILE) ?? "";
  } catch {
    return "";
  }
}
const listOf = (botId: string) => salvageResting(readMemoryTopic(botId, RESTING_FILE) ?? "");

function readPickResults(entries: readonly PickEntry[], reader: NonNullable<MemorySleepDeps["pickResults"]>): boolean {
  const chats = new Map<string, PickEntry[]>();
  for (const pick of entries) {
    if (pick.kind || !pick.thread || pick.binding === "unbound" || pickOutcome(pick).actual) continue;
    const picks = chats.get(pick.thread);
    if (picks) picks.push(pick);
    else chats.set(pick.thread, [pick]);
  }
  let changed = false;
  for (const [thread, picks] of chats) {
    const messages = reader.messages(thread);
    const reports = picks.flatMap((pick) => {
      const result = reader.read(pick, messages);
      return result ? [{ pick, result }] : [];
    });
    const sources = pendingRows(messages, reports.map(({ result }) => result.messageId));
    for (const { pick, result } of reports) {
      if (savePickResult(pick, result, sources.get(result.messageId))) changed = true;
    }
  }
  return changed;
}

type AskedRest = { plan: RestPlan; before: string; madeAt: number };
type Rest = { lines: RestLine[]; nights: RestNight[]; torn: boolean; counts: RestCounts };

const rowOf = (line: Pick<RestItem, "kind" | "text" | "why">): RestRow => ({ text: (line.kind === "note" ? cleanerSkip : secretLike)(line.text) ? null : redactRoomMemory(line.text), kind: line.kind === "note" ? "note" : line.why === "go-ahead" ? "go-ahead" : "choice" });

function restCounts(botId: string, lines: readonly RestLine[], timeline: string, before: readonly RestNight[], after: readonly RestNight[]): RestCounts {
  const raw = memoryFileRaw(botId);
  const loaded = shownMemory(loadedMemory(raw));
  const loadedBytes = (nights: readonly RestNight[]) => Buffer.byteLength(loaded + picksBlock(timeline, undefined, undefined, restingPicks(timeline, nights)));
  const stands = new Set(savedNotes(botId, raw).all.split("\n").map(restNoteKey));
  const shown = lines.filter((line) => line.kind === "pick" || line.back || !stands.has(restNoteKey(line.text)));
  const count = (kind: RestLine["kind"], why?: RestLine["why"]) => shown.filter((line) => !line.back && line.kind === kind && (!why || line.why === why)).length;
  return {
    goAheads: count("pick", "go-ahead"), choices: count("pick", "small-unused"), notes: count("note"), back: shown.filter((line) => line.back).length,
    beforeBytes: loadedBytes(before) + shown.reduce((sum, line) => sum + (line.kind === "note" && !line.back ? Buffer.byteLength(line.text) + 1 : 0), 0), afterBytes: loadedBytes(after),
    kept: loaded.split("\n").filter((line) => BULLET.test(line)).length + new Set(readPicks(timeline).map(({ id }) => id)).size - restingPicks(timeline, after).size,
    items: shown.map((line) => ({ ...rowOf(line), back: line.back })),
  };
}

/** What of a plan still holds: never a pick that always loads, one changed since the plan was made, one a person put back, or anything once the chat it read has changed. */
function planRest(botId: string, { plan, before, madeAt }: AskedRest): Rest {
  const list = readMemoryTopic(botId, RESTING_FILE);
  const { nights, whole } = salvageResting(list ?? "");
  const now = standing(nights);
  const timeline = timelineOf(botId);
  const was = new Map(readPicks(before).map((entry) => [entry.id, entry]));
  const picks = new Map(readPicks(timeline).map((entry) => [entry.id, entry]));
  // the person may have undone its return since the plan was made
  const due = new Set(plan.back.filter((item) => standingOf(now, item)?.undone === item.undone).map(({ id }) => id));
  const lastUsed = new Map(plan.back.map((item) => [item.id, item.lastUsed]));
  // a cut list may have lost the line that loads an item again, so all it still names does
  const back = [...now.values()].filter((line) => line.kind === "pick" && !line.back && (!whole || due.has(line.id)))
    .map((line) => ({ ...line, ...(due.has(line.id) ? { lastUsed: lastUsed.get(line.id) } : {}), back: true }));
  const rest = plan.rest.length && plan.stands?.() === false ? [] : plan.rest;
  const fresh = [...new Map(rest.map((item) => [item.id, item])).values()].flatMap((item): RestLine[] => {
    const last = standingOf(now, item);
    const [old, entry] = item.kind === "pick" ? [was.get(item.id), picks.get(item.id)] : [];
    if ((last && (!last.back || last.kept)) || !old || !entry || pickMark(old) !== pickMark(entry) || touchedAt(entry) > madeAt || staysAwake(entry)) return [];
    const said = item.text.replace(/\s+/g, " ").toLowerCase();
    return said.includes(lead(entry.key)) || said.includes(lead(entry.picked)) ? [{ ...item, back: false, mark: pickMark(entry) }] : [];
  });
  const plus = (lines: RestLine[]) => [...nights, { runId: "", at: 0, lines }];
  const fits = restingPicks(timeline, plus([...back, ...fresh]));
  const lines = [...fresh.filter(({ id }) => fits.has(id)), ...back];
  return { lines, nights, torn: list !== null && !whole, counts: restCounts(botId, lines, timeline, whole ? nights : [], plus(lines)) };
}

/** Saves the list, a torn one set aside first. */
function writeRestList(botId: string, nights: readonly RestNight[]): void {
  const path = join(workspaceDir(botId), "memory", RESTING_FILE);
  const old = readMemoryTopic(botId, RESTING_FILE);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (old !== null && !salvageResting(old).whole) writeFileAtomic(path.replace(/\.md$/, `.conflict-${sha8(old)}.md`), old, { mode: 0o600 });
  writeFileAtomic(path, renderResting(nights), { mode: 0o600 });
}

const markUndone = (nights: readonly RestNight[], runId: string, undoneAt: number) => nights.map((night) => (night.runId === runId ? { ...night, undoneAt } : night));
const stopped = (signal: AbortSignal) => (signal.reason === "cancelled" ? "cancelled" : "timeout");

/** Runs each bot's night once it has been quiet SLEEP_IDLE_MS, once a day and at most once per SLEEP_GAP_MS. Never on the reply path. */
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

  /** Nights on any PC, including those that only brought items back. */
  const nightsOf = (botId: string, all: readonly RestNight[]): RestNight[] => {
    const { run } = bots.get(botId) ?? {};
    // Only backNow uses eight hex digits for chat returns. A night uses sixteen.
    const list = all.filter((night) => isNight(night) && ((night.lines.length && !/^[0-9a-f]{8}$/.test(night.runId)) || night.lines.some(({ back }) => !back)));
    return [...(run && !list.some(({ runId }) => runId === run.runId) ? [{ lines: [], ...run }] : []), ...list];
  };

  const countsOf = (botId: string, night: RestNight, timeline: string, nights: readonly RestNight[]) => restCounts(botId, night.lines, timeline, nights.filter(({ runId }) => runId !== night.runId), nights);

  /** The lines a night of an older version moved out of MEMORY.md, as its Undo puts them back. */
  const movedBy = (botId: string, { runId, lines }: RestNight, list: readonly RestNight[]) => {
    const { run } = bots.get(botId) ?? {};
    const notes = lines.filter(({ kind }) => kind === "note");
    const [before, after] = notes.length ? [listedAsResting(list, "note"), listedAsResting(markUndone(list, runId, now()), "note")] : [];
    return [
      ...notes.filter(({ id }) => before?.has(id) && !after?.has(id)),
      ...(run?.runId === runId ? run.moves : []).map(({ text, after: above }) => ({ text, mark: lineMark(above ?? undefined), above })),
    ];
  };

  const tell = (botId: string, made?: RestCounts) => {
    const { untold, ...record } = bots.get(botId) ?? {};
    if (!untold) return;
    deps.changed(botId);
    const { nights } = listOf(botId);
    const night = nights.find(({ runId }) => runId === untold);
    if (night && night.undoneAt === undefined && !(!made && deps.told?.(botId, untold))) {
      const { items: _items, ...rest } = made ?? countsOf(botId, night, timelineOf(botId), nights);
      deps.archived?.(botId, { runId: untold, count: 0, rest });
    }
    bots.set(botId, record);
    save();
  };

  // its line in the chat is owed before the list is written, so a stop between the two still tells it
  const putRest = (botId: string, { lines, nights, counts }: Rest) => {
    const runId = createHash("sha256").update(JSON.stringify([day(now()), nights.length, lines.map(({ kind, id, back }) => [kind, id, back])])).digest("hex").slice(0, 16);
    bots.set(botId, { ...bots.get(botId), untold: runId });
    if (!save()) throw new Error("the record of the night could not be saved");
    writeRestList(botId, [...nights, { runId, at: nextNightAt(nights, now()), lines }]);
    tell(botId, counts);
  };

  const wake = (botId: string) => {
    if (!deps.live(botId) || !deps.enabled(botId)) return;
    try {
      const { nights, whole } = listOf(botId);
      const rows = whole ? idleRows(timelineOf(botId), nights, worksBy(deps.routines?.(botId) ?? [])) : [];
      if (!rows.length) return;
      writeRestList(botId, backNow(nights, rows, now()));
      deps.changed(botId);
    } catch (error) {
      console.warn(`[memory-sleep] could not close rows (${error instanceof Error ? error.name : "error"})`);
    }
  };

  const dryRun = async (botId: string, signal: AbortSignal, dream: NonNullable<MemorySleepDeps["dream"]>) => {
    if (deps.busy(botId)) return arm(botId);
    const record = bots.get(botId) ?? {};
    const waited = now() - (record.at ?? -Infinity);
    if (waited >= 0 && waited < SLEEP_GAP_MS) return arm(botId, SLEEP_GAP_MS - waited);
    const started = now();
    bots.set(botId, { ...record, at: started });
    save();
    const asks = await dream.asks(botId, signal);
    if (disposed) return;
    if (!asks) return log({ botId, mode: "dry", ms: now() - started, result: signal.aborted ? stopped(signal) : "error" });
    const plan = deps.enabled(botId) ? await askRest(botId) : null;
    if (disposed) return;
    const rest = plan && planRest(botId, plan);
    dream.plan(botId, started, asks, rest?.lines.length ? rest.counts : undefined);
    deps.changed(botId);
    const count = (op: string) => asks.items.filter((item) => item.op === op).length;
    log({ botId, mode: "dry", closes: count("close"), asked: count("ask"), fellOut: count("fall-out"), threads: asks.threads, skipped: asks.skipped, unchecked: asks.unchecked, ms: now() - started, result: "dry" });
  };

  const run = async (botId: string, signal: AbortSignal) => {
    load();
    tell(botId);
    if (!deps.live(botId)) return deps.dream ? dryRun(botId, signal, deps.dream) : undefined;
    if (!deps.enabled(botId)) return;
    if (deps.busy(botId)) return arm(botId);
    const record = bots.get(botId) ?? {};
    wake(botId);
    if (record.day === day(now())) return;
    const waited = now() - (record.at ?? -Infinity);
    // a stamp ahead of the clock does not count: a wait past 2^31 ms fires at once, over and over
    if (waited >= 0 && waited < SLEEP_GAP_MS) return arm(botId, SLEEP_GAP_MS - waited);
    const started = now();
    // the gap counts from the start, so a run that fails or is cut short waits it out too
    bots.set(botId, { ...record, at: started });
    save();
    const plan = await askRest(botId);
    if (disposed || !deps.enabled(botId)) return;
    if (deps.busy(botId)) {
      log({ botId, ms: now() - started, result: "conflict" });
      // the look kept the days it read, so trying again costs nothing
      bots.set(botId, record);
      save();
      return arm(botId);
    }
    if (!deps.live(botId)) return log({ botId, ms: now() - started, result: "dry" });
    try {
      if (deps.pickResults) {
        const notes = parseTimeline(readMemoryTopic(botId, PICKS_FILE) ?? "");
        if (readPickResults(notes.entries, deps.pickResults)) {
          writeFileAtomic(join(workspaceDir(botId), "memory", PICKS_FILE), renderTimeline(notes), { mode: 0o600 });
          deps.changed(botId);
        }
      }
      const rest = plan && planRest(botId, plan);
      if (rest?.lines.length) putRest(botId, rest);
      // nothing new to rest, but a torn list rests nothing until it reads whole again
      else if (rest?.torn) writeRestList(botId, rest.nights);
      // a night that could not look tries again the same day
      if (rest || !deps.restPlan) {
        bots.set(botId, { ...bots.get(botId), day: day(started) });
        save();
      }
      log({ botId, rested: rest?.lines.length ?? 0, ms: now() - started, result: rest?.lines.length ? "saved" : "none" });
    } catch (error) {
      log({ botId, ms: now() - started, result: "error" });
      console.warn(`[memory-sleep] write failed (${error instanceof Error ? error.name : "error"})`);
    }
  };

  const latest = (botId: string): MemoryCleanRun | null => {
    load();
    const { run } = bots.get(botId) ?? {};
    const { nights: list, whole } = listOf(botId);
    // as the prompt has it: a torn list, or Auto Notes off, rests nothing
    const rests = whole && (deps.notesOn ?? deps.enabled)(botId) ? list : [];
    const nights = nightsOf(botId, list);
    const newest = nights.at(-1);
    if (!newest) return null;
    const own = newest.runId === run?.runId ? run : undefined;
    const timeline = timelineOf(botId);
    const rest = own ? undefined : countsOf(botId, newest, timeline, rests);
    const resting = restingItems(timeline, "", rests).filter(({ kind }) => kind === "pick");
    const stands = new Set(savedNotes(botId).all.split("\n").map(restNoteKey));
    const movedOut = nights.filter(({ undoneAt }) => undoneAt === undefined).flatMap((night) => {
      const lines = movedBy(botId, night, list).filter(({ text }) => !stands.has(restNoteKey(text)));
      if (!lines.length) return [];
      const still = restingPicks(timeline, markUndone(rests, night.runId, now()));
      return [{ runId: night.runId, at: night.at, items: lines.map(({ text }) => rowOf({ kind: "note", text, why: "small-unused" })), choices: resting.filter(({ id }) => !still.has(id)).length }];
    });
    const count = (why: z.infer<typeof movedSchema>["why"]) => own?.moves.filter((move) => move.why === why).length ?? 0;
    return {
      runId: newest.runId, at: newest.at, files: ["MEMORY.md", DREAMED_FILE], beforeBytes: (own ?? rest!).beforeBytes, afterBytes: (own ?? rest!).afterBytes,
      merged: count("duplicate"), replaced: count("replaced"), moved: own?.moves.length ?? 0, undoneAt: newest.undoneAt ?? null, undoable: newest.undoneAt === undefined,
      ...(rest ? { rest, older: nights.filter((each) => each !== newest && each.undoneAt === undefined).map(({ runId }) => runId), resting: resting.map(rowOf), movedOut } : {}),
    };
  };

  // MEMORY.md first, then the record: after a stop between them the line stands, so the next press only closes the row
  const undo = (botId: string, runId: string): UndoResult => {
    load();
    const list = listOf(botId).nights;
    const nights = nightsOf(botId, list);
    if (!nights.length) return { ok: false, error: "no-run" };
    const night = nights.find((each) => each.runId === runId);
    if (!night) return { ok: false, error: "not-newest" };
    if (night.undoneAt !== undefined) return { ok: false, error: "undone" };
    if (running?.botId === botId || deps.busy(botId)) return { ok: false, error: "busy" };
    const { run, ...record } = bots.get(botId) ?? {};
    const undoneAt = now();
    const own = run?.runId === runId ? run : undefined;
    const lines = movedBy(botId, night, list);
    let restored = 0;
    if (lines.length) {
      const raw = memoryFileRaw(botId);
      let text = raw === MEMORY_SEED ? "" : raw;
      for (const line of lines) {
        if (savedNotes(botId, text).all.split("\n").some((row) => restNoteKey(row) === restNoteKey(line.text))) continue;
        text = putBack(text, line);
        restored += 1;
      }
      if (restored) {
        if (saveMemoryFile(botId, text, rawRevision(raw)).conflict) return { ok: false, error: "busy" };
        deps.tidied?.(botId, raw, text);
      }
    }
    // read again: the save took a moment, and a row whose line is in no file stays open
    const stands = new Set(savedNotes(botId).all.split("\n").map(restNoteKey));
    if (!lines.every((line) => stands.has(restNoteKey(line.text)))) return { ok: false, error: "busy" };
    const fresh = listOf(botId).nights;
    if (fresh.some((each) => each.runId === runId)) writeRestList(botId, markUndone(fresh, runId, undoneAt));
    if (own) {
      bots.set(botId, { ...record, run: { ...own, undoneAt } });
      save();
    }
    deps.changed(botId);
    return { ok: true, revision: readMemoryFile(botId).revision, restored, skipped: lines.length - restored };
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

  return {
    latest,
    undo,
    rest(botId, plan, madeAt) {
      load();
      const rest = planRest(botId, { plan, before: timelineOf(botId), madeAt });
      if (!rest.lines.length) return null;
      const live = deps.live(botId);
      if (live) putRest(botId, rest);
      return { rest: rest.counts, live };
    },
    back(botId, items) {
      if (!deps.live(botId)) return false;
      const { lines, nights } = planRest(botId, { plan: { rest: [], back: [...items] }, before: "", madeAt: 0 });
      if (!lines.length) return true;
      writeRestList(botId, backNow(nights, lines, now()));
      deps.changed(botId);
      return true;
    },
    wake,
    onSettled(botId) {
      arm(botId);
      wake(botId);
    },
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
