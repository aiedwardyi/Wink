// Live nights may ask during a turn, but only write between turns.
// It writes only memory/resting.md and its own state. MEMORY.md changes here only when a person presses Undo on a night an older version ran.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { DREAMED_FILE, putBack } from "./dream-archive.ts";
import type { DreamAsks } from "./dream-live.ts";
import { cleanerSkip, sha8 } from "./memory-clean.ts";
import { secretLike } from "./memory-pass.ts";
import { NIGHT, type LabelDeps } from "./night-choices.ts";
import { worksBy, type RestItem, type RestPlan } from "./note-rest-plan.ts";
import { backNow, idleRows, isHeld, isNight, labelRun, lineMark, listedAsResting, nextNightAt, pickMark, pickText, renderResting, RESTING_FILE, restingItems, restingPicks, restNoteKey, salvageResting, standing, standingOf, staysAwake, type RestLine, type RestNight } from "./note-rest.ts";
import { onceOnly, PICKS_FILE, picksBlock, pickStamp, readPicks, touchedAt } from "./picks.ts";
import { redactRoomMemory } from "./redact.ts";
import { clearSwaps, loadedMemory, MEMORY_SEED, memoryFileRaw, rawRevision, readMemoryFile, readMemoryTopic, savedNotes, saveMemoryFile, shownMemory, workspaceDir } from "./workspace.ts";

export const SLEEP_IDLE_MS = 30 * 60_000;
export const SLEEP_GAP_MS = 6 * 60 * 60_000;
const SLEEP_TIMEOUT_MS = 120_000;
const STATE_FILE = "memory-sleep.json";

const movedSchema = z.object({ text: z.string(), why: z.enum(["duplicate", "replaced", "expired"]), after: z.string().nullable() });
const runSchema = z.object({ runId: z.string(), at: z.number(), beforeBytes: z.number(), afterBytes: z.number(), moves: z.array(movedSchema), undoneAt: z.number().optional() });
// day: the last one with a finished night; untold: a night whose line in the chat is not said yet; run: the last tidy of a version before 1.0.354, which is on no list
const botStateSchema = z.object({ day: z.string().optional(), at: z.number().optional(), tries: z.number().optional(), untold: z.string().optional(), run: runSchema.optional().catch(undefined) });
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
  result: "saved" | "none" | "error" | "timeout" | "cancelled" | "dry";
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
  startup?(start: () => void): void;
  /** Dreaming's mode, read again just before the list is written: every bot not set to live dreams dry. */
  live(botId: string): boolean;
  /** The bot can use workspace files and Auto Notes is on. */
  enabled(botId: string): boolean;
  /** Auto Notes alone, as the prompt asks it. */
  notesOn?(botId: string): boolean;
  /** Any turn of the bot running. */
  busy(botId: string): boolean;
  /** What rests or the dry plan changed on disk, so an open Memory page reloads it. night: nothing came back, so no message waits for the search to know it. */
  changed(botId: string, night?: boolean): void;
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
  /** Gives the choices of a live bot that have none a label: after a reply, a saved answer and a start, and at night what is left. */
  label?(botId: string, pass: Pick<LabelDeps, "signal" | "save" | "more">): Promise<"done" | "left" | "failed">;
  /** Dreaming (dream-live.ts): a dry bot's pass plans its asks and choices and writes nothing else. */
  dream?: {
    asks(botId: string, signal: AbortSignal): Promise<DreamAsks | null>;
    plan(botId: string, at: number, asks: DreamAsks, rest?: RestCounts): void;
  };
  now?(): number;
}

export interface MemorySleep {
  /** Call when any turn of the bot settles, including a turn that outlasted the two answers. */
  onSettled(botId: string): void;
  /** Call when an answer of the bot was saved, which can be after its turn. */
  onSaved(botId: string): void;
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
const afterFour = (at: number, date: string) => day(at) === date && new Date(at).getHours() >= NIGHT.hour;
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

type Pass = { botId: string; done: Promise<void>; controller: AbortController; labels?: boolean };
type AskedRest = { plan: RestPlan; before: string; madeAt: number };
type Rest = { lines: RestLine[]; nights: RestNight[]; counts: RestCounts };

const rowOf = (line: Pick<RestItem, "kind" | "text" | "why">): RestRow => ({ text: (line.kind === "note" ? cleanerSkip : secretLike)(line.text) ? null : redactRoomMemory(line.text), kind: line.kind === "note" ? "note" : line.why === "go-ahead" ? "go-ahead" : "choice" });

function restCounts(botId: string, lines: readonly RestLine[], timeline: string, before: readonly RestNight[], after: readonly RestNight[]): RestCounts {
  const raw = memoryFileRaw(botId);
  const loaded = shownMemory(loadedMemory(raw));
  const loadedBytes = (nights: readonly RestNight[]) => Buffer.byteLength(loaded + picksBlock(timeline, undefined, undefined, restingPicks(timeline, nights)));
  const stands = new Set(savedNotes(botId, raw).all.split("\n").map(restNoteKey));
  const out = restingPicks(timeline, after);
  const gone = restingPicks(timeline, before);
  const shown = lines.filter((line) => line.kind === "pick" ? !line.about || (out.has(line.id) && !gone.has(line.id)) : line.back || !stands.has(restNoteKey(line.text)))
    .map((line) => (isHeld(line) ? { ...line, back: false } : line));
  const count = (kind: RestLine["kind"], why?: RestLine["why"]) => shown.filter((line) => !line.back && line.kind === kind && (!why || line.why === why)).length;
  return {
    goAheads: count("pick", "go-ahead"), choices: count("pick", "small-unused"), notes: count("note"), back: shown.filter((line) => line.back).length,
    beforeBytes: loadedBytes(before) + shown.reduce((sum, line) => sum + (line.kind === "note" && !line.back ? Buffer.byteLength(line.text) + 1 : 0), 0), afterBytes: loadedBytes(after),
    kept: loaded.split("\n").filter((line) => BULLET.test(line)).length + new Set(readPicks(timeline).map(({ id }) => id)).size - out.size,
    items: shown.map((line) => ({ ...rowOf(line), back: line.back })),
  };
}

/** What of a plan still holds: never a pick that always loads, one changed since the plan was made, one a person put back, or anything once the chat it read has changed. */
function planRest(botId: string, { plan, before, madeAt }: AskedRest, routines: string[] = []): Rest {
  const list = readMemoryTopic(botId, RESTING_FILE);
  const { nights, whole } = salvageResting(list ?? "");
  const now = standing(nights);
  const timeline = timelineOf(botId);
  const was = new Map(readPicks(before).map((entry) => [entry.id, entry]));
  const picks = new Map(readPicks(timeline).map((entry) => [entry.id, entry]));
  // the person may have undone its return since the plan was made
  const due = new Set(plan.back.filter((item) => !standingOf(now, item)?.about && standingOf(now, item)?.undone === item.undone).map(({ id }) => id));
  const lastUsed = new Map(plan.back.map((item) => [item.id, item.lastUsed]));
  // a cut list may have lost the line that loads an item again, so all it still names does
  const back = [...now.values()].filter((line) => line.kind === "pick" && !line.back && !line.about && (!whole || due.has(line.id)))
    .map((line) => ({ ...line, ...(due.has(line.id) ? { lastUsed: lastUsed.get(line.id) } : {}), back: true }));
  const rest = plan.rest.length && plan.stands?.() === false ? [] : plan.rest;
  const routine = worksBy(routines);
  const same = (id: string) => {
    const old = was.get(id);
    const entry = picks.get(id);
    return old && entry && !onceOnly(entry) && pickMark(old) === pickMark(entry) && touchedAt(entry) <= madeAt;
  };
  const fresh = [...new Map(rest.map((item) => [item.id, item])).values()].flatMap((item): RestLine[] => {
    const last = standingOf(now, item);
    const entry = item.kind === "pick" && picks.get(item.id);
    if (!entry || last?.kept || (last && !last.back && last.mark === pickMark(entry) && !(item.about && !last.about)) || !same(item.id)) return [];
    if (item.about ? routine(item) : staysAwake(entry)) return [];
    if (plan.targets?.get(item.id)?.some((id) => !same(id))) return [];
    const said = item.text.replace(/\s+/g, " ").toLowerCase();
    return said.includes(lead(entry.key)) || said.includes(lead(entry.picked)) ? [{ ...item, back: isHeld(item), mark: pickMark(entry) }] : [];
  });
  const plus = (lines: RestLine[]) => [...nights, { runId: "", at: 0, lines }];
  const fits = restingPicks(timeline, plus([...back, ...fresh]));
  const lines = [...fresh.filter(({ id, about }) => about || fits.has(id)), ...back];
  return { lines, nights, counts: restCounts(botId, lines, timeline, whole ? nights : [], plus(lines)) };
}

/** Saves the list, a torn one set aside first. */
function writeRestList(botId: string, nights: readonly RestNight[]): void {
  const path = join(workspaceDir(botId), "memory", RESTING_FILE);
  const old = readMemoryTopic(botId, RESTING_FILE);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (old !== null && !salvageResting(old).whole) writeFileAtomic(path.replace(/\.md$/, `.conflict-${sha8(old)}.md`), old, { mode: 0o600 });
  writeFileAtomic(path, renderResting(nights), { mode: 0o600 });
}

// the sorting goes on all the time, so one Undo takes back every run of it
const markUndone = (nights: readonly RestNight[], runId: string, undoneAt: number) => nights.map((night) =>
  (night.runId === runId || (night.undoneAt === undefined && [runId, night.runId].every((each) => each.endsWith("-labels"))) ? { ...night, undoneAt } : night));
const stopped = (signal: AbortSignal) => (signal.reason === "cancelled" ? "cancelled" : "timeout");

/** One bot at a time. A completed plan waits for a turn to settle without holding up other bots. */
export function createMemorySleep(deps: MemorySleepDeps): MemorySleep {
  const now = deps.now ?? Date.now;
  const statePath = join(deps.dataDir, STATE_FILE);
  const bots = new Map<string, BotState>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const queue = new Map<string, number | undefined>();
  const ready = new Map<string, AskedRest>();
  // when a pass got no label at all
  const unanswered = new Map<string, number>();
  let running: Pass | undefined;
  let disposed = false;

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

  const arm = (botId: string, wait = deps.live(botId) ? 0 : SLEEP_IDLE_MS, reply?: number) => {
    if (disposed) return;
    clearTimeout(timers.get(botId));
    const timer = setTimeout(() => {
      timers.delete(botId);
      queue.set(botId, reply);
      pump();
    }, wait);
    timer.unref?.();
    timers.set(botId, timer);
  };

  const askRest = async (botId: string, signal: AbortSignal): Promise<AskedRest | null> => {
    const [before, madeAt] = [timelineOf(botId), now()];
    try {
      const plan = await deps.restPlan?.(botId, signal);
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
    deps.changed(botId, true);
    const { nights } = listOf(botId);
    const night = nights.find(({ runId }) => runId === untold);
    if (night && night.undoneAt === undefined && !(!made && deps.told?.(botId, untold))) {
      const { items: _items, ...rest } = made ?? countsOf(botId, night, timelineOf(botId), nights);
      deps.archived?.(botId, { runId: untold, count: 0, rest });
    }
    bots.set(botId, record);
    save();
  };

  /** The labels given since the last night, which one Undo takes back together. */
  const openLabels = (nights: readonly RestNight[]) => {
    const last = nights.findLast(({ runId }) => labelRun(runId));
    return last?.runId.endsWith("-labels") ? last : undefined;
  };

  /** Saves the labels of one reply, but for an answer changed since it was asked. False when none was left. */
  const putLabels = (botId: string, labels: readonly RestItem[]): boolean => {
    const { nights, whole } = listOf(botId);
    if ((nights.length && !whole) || !deps.enabled(botId) || !deps.live(botId)) return false;
    const picks = new Map(readPicks(timelineOf(botId)).map((entry) => [entry.id, entry]));
    const lines = labels.flatMap((item): RestLine[] => {
      const entry = picks.get(item.id);
      return entry && pickText(entry) === item.text ? [{ ...item, back: isHeld(item), mark: pickMark(entry) }] : [];
    });
    if (!lines.length) return false;
    const open = openLabels(nights);
    writeRestList(botId, open ? nights.map((night) => (night === open ? { ...night, lines: [...night.lines, ...lines] } : night))
      : [...nights, { runId: `${createHash("sha256").update(JSON.stringify([now(), lines])).digest("hex").slice(0, 16)}-labels`, at: nextNightAt(nights, now()), lines }]);
    return true;
  };

  /** False while a chat is being written or more is left than one pass asks, and then a later pass goes on. */
  const giveLabels = async (pass: Pass): Promise<boolean> => {
    const { botId, controller: { signal } } = pass;
    const waited = now() - (unanswered.get(botId) ?? -Infinity);
    if (!deps.label || (waited >= 0 && waited < NIGHT.retryMs) || openLabels(listOf(botId).nights)?.undoneAt !== undefined) return true;
    if (deps.busy(botId)) return false;
    const until = now() + NIGHT.totalMs / 2;
    // each change makes the search read everything again
    let [unsaid, said] = [false, now()];
    const say = () => {
      if (unsaid) deps.changed(botId, true);
      [unsaid, said] = [false, now()];
    };
    const save = (labels: RestItem[]) => {
      unsaid = putLabels(botId, labels) || unsaid;
      if (now() - said >= 60_000) say();
    };
    pass.labels = true;
    const result = await deps.label(botId, { signal, save, more: () => !deps.busy(botId) && now() < until });
    pass.labels = false;
    say();
    if (signal.aborted) return false;
    if (result === "failed") unanswered.set(botId, now());
    else unanswered.delete(botId);
    if (result === "left" && !deps.busy(botId)) arm(botId, 0);
    return result !== "left";
  };

  // its line in the chat is owed before the list is written, so a stop between the two still tells it
  const putRest = (botId: string, { lines, nights, counts }: Rest) => {
    const labels = openLabels(nights);
    if (!lines.length && !labels) return;
    const hash = createHash("sha256").update(JSON.stringify([day(now()), nights.length, lines.map(({ kind, id, back }) => [kind, id, back])])).digest("hex").slice(0, 16);
    const runId = !lines.length || lines.some((line) => line.about) ? `${hash}-choices` : hash;
    const next = [...nights, { runId, at: nextNightAt(nights, now()), lines }];
    const made = counts.items.length > 0;
    const untold = made ? runId : labels && labels.undoneAt === undefined && countsOf(botId, labels, timelineOf(botId), nights).items.length ? labels.runId : undefined;
    if (!untold) return writeRestList(botId, next);
    bots.set(botId, { ...bots.get(botId), untold });
    if (!save()) throw new Error("the record of the night could not be saved");
    writeRestList(botId, next);
    tell(botId, made ? counts : undefined);
  };

  const wake = (botId: string) => {
    if (!deps.live(botId) || !deps.enabled(botId)) return;
    try {
      const { nights, whole } = listOf(botId);
      const rows = whole ? idleRows(timelineOf(botId), nights, worksBy(deps.routines?.(botId) ?? [])) : [];
      // what an older version put away loads again with the night, which tells it in the chat
      const torn = nights.length > 0 && !whole && !planRest(botId, { plan: { rest: [], back: [] }, before: "", madeAt: 0 }).lines.length;
      if (!rows.length && !torn) return;
      writeRestList(botId, torn ? nights : backNow(nights, rows, now()));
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
    const plan = deps.enabled(botId) ? await askRest(botId, signal) : null;
    if (disposed) return;
    const rest = plan && planRest(botId, plan);
    dream.plan(botId, started, asks, rest?.lines.length ? rest.counts : undefined);
    deps.changed(botId);
    const count = (op: string) => asks.items.filter((item) => item.op === op).length;
    log({ botId, mode: "dry", closes: count("close"), asked: count("ask"), fellOut: count("fall-out"), threads: asks.threads, skipped: asks.skipped, unchecked: asks.unchecked, ms: now() - started, result: "dry" });
  };

  const finished = (botId: string, date: string) => {
    const { nights, whole } = listOf(botId);
    return whole && nights.some(({ at, runId }) => (/^[0-9a-f]{16}$/.test(runId) || runId.endsWith("-choices")) && afterFour(at, date));
  };

  const run = async (pass: Pass, reply?: number) => {
    const { botId, controller: { signal } } = pass;
    load();
    tell(botId);
    const waiting = ready.get(botId);
    ready.delete(botId);
    if (!deps.live(botId)) return deps.dream ? dryRun(botId, signal, deps.dream) : undefined;
    if (!deps.enabled(botId)) return;
    const started = waiting?.madeAt ?? now();
    const date = day(started);
    const record = bots.get(botId) ?? {};
    if (!deps.busy(botId)) wake(botId);
    if (!waiting && (!await giveLabels(pass) || disposed)) return;
    if (record.day === date || !deps.restPlan) return;
    let plan = waiting;
    if (!plan) {
      if (!afterFour(reply ?? started, date) || finished(botId, date)) return;
      if (readMemoryTopic(botId, PICKS_FILE) === null) return;
      const tries = record.at && day(record.at) === date ? record.tries ?? 0 : 0;
      if (tries && (tries >= NIGHT.attempts || reply === undefined || reply < record.at! + NIGHT.retryMs)) return;
      bots.set(botId, { ...record, at: started, tries: tries + 1 });
      save();
      plan = await askRest(botId, signal) ?? undefined;
      if (disposed || signal.aborted || !plan) {
        bots.set(botId, { ...bots.get(botId), at: now() });
        save();
        return log({ botId, ms: now() - started, result: signal.aborted ? stopped(signal) : "error" });
      }
    }
    if (!deps.enabled(botId) || !deps.live(botId) || finished(botId, date)) return;
    if (deps.busy(botId)) {
      ready.set(botId, plan);
      return;
    }
    const rest = planRest(botId, plan, deps.routines?.(botId));
    putRest(botId, rest);
    bots.set(botId, { ...bots.get(botId), day: date, tries: 0 });
    save();
    log({ botId, rested: rest.lines.length, ms: now() - started, result: rest.lines.length ? "saved" : "none" });
  };

  const latest = (botId: string): MemoryCleanRun | null => {
    load();
    const { run } = bots.get(botId) ?? {};
    const { nights: list, whole } = listOf(botId);
    // as the prompt has it: a torn list, or Auto Notes off, rests nothing
    const rests = whole && (deps.notesOn ?? deps.enabled)(botId) ? list : [];
    const nights = nightsOf(botId, list);
    const timeline = timelineOf(botId);
    const away = restingPicks(timeline, rests);
    const newest = nights.findLast(({ runId, undoneAt, lines }) => !runId.endsWith("-labels") || undoneAt !== undefined || lines.some(({ id }) => away.has(id)));
    if (!newest) return null;
    const own = newest.runId === run?.runId ? run : undefined;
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
    if ((running?.botId === botId && !running.labels) || deps.busy(botId)) return { ok: false, error: "busy" };
    if (running?.botId === botId) running.controller.abort("cancelled");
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
    const botId = queue.keys().next().value;
    if (!botId) return;
    const reply = queue.get(botId);
    queue.delete(botId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort("timeout"), deps.live(botId) ? NIGHT.totalMs : SLEEP_TIMEOUT_MS);
    timer.unref?.();
    const pass: Pass = { botId, controller, done: Promise.resolve() };
    running = pass;
    pass.done = run(pass, reply)
      .catch((error) => console.warn(`[memory-sleep] tidy failed (${error instanceof Error ? error.name : "error"})`))
      .finally(() => {
        clearTimeout(timer);
        running = undefined;
        pump();
      });
  };

  const start = () => {
    for (const botId of deps.bots()) {
      clearSwaps(workspaceDir(botId));
      arm(botId);
    }
  };
  if (deps.startup) deps.startup(start);
  else start();

  return {
    latest,
    undo,
    rest(botId, plan, madeAt) {
      load();
      const rest = planRest(botId, { plan, before: timelineOf(botId), madeAt }, deps.routines?.(botId));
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
      arm(botId, undefined, now());
    },
    onSaved(botId) {
      if (deps.live(botId)) arm(botId, 0, queue.get(botId));
    },
    onTurn(botId) {
      if (running?.botId === botId && !deps.live(botId)) running.controller.abort("cancelled");
    },
    async idle() {
      while (running) await running.done;
    },
    dispose() {
      disposed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      queue.clear();
      ready.clear();
      running?.controller.abort();
    },
  };
}
