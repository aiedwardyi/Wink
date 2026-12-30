import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { uptime as systemUptime } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

import { setAsideFile, writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import type { RuntimeEvent } from "./contracts.ts";
import type { Message } from "./store.ts";
import { redactSecretsInText } from "./redact.ts";
import { inertMentions } from "./replies.ts";
import { saveOnStartup } from "./save-defer.ts";
import type { GithubProblem, RoutineRequestOperation, RoutineRequestSchedule } from "../shared/routine-request.ts";
import { githubPrompt, githubTask } from "../shared/github-prompt.ts";
import { githubSchedule } from "./github-schedule.ts";
import { GithubReader, claimGithubEvents, githubProblem, githubSlowdown, reviewedKeys, commitOf, pullOf, type GithubOptions, type GithubStart, type PullEvent, type PullRead } from "./routine-github.ts";
import { isRoutineRow, pathRows } from "../shared/path-rows.ts";
import type { RoutineRunCardData } from "../shared/routine-run.ts";
import { activeRunForRoutine, runThread } from "../shared/working-thread.ts";
import { WAKE_LATE_MS, wakeFireLine } from "./self-wake.ts";

export type RoutineSchedule = RoutineRequestSchedule;

/** `cloud` runs the agent itself inside the bot's Box VM. `maus` keeps
 * using the provider selected on the MAUS and only borrows its configured
 * computer tools, if any. */
export type RoutineRunOn = "maus" | "cloud";

const persistedSourceThreadId = z.string().trim().min(1).optional().catch(undefined);

export type RoutineRunTrigger = "schedule" | "manual" | "webhook";

/** Triggers that begin with nobody at the keyboard. Manual runs are tapped
 * by a person (attended); schedule and webhook deliveries are not, so turns
 * they start keep Auto mode but not an Ask bot's grants. */
export function routineTriggerIsUnattended(trigger?: RoutineRunTrigger): boolean {
  return trigger === "schedule" || trigger === "webhook";
}

type RoutineRunStatus =
  | "queued"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "missed";

export interface Routine {
  requestedBy?: string[];
  id: string;
  name: string;
  prompt: string;
  botId: string;
  runOn: RoutineRunOn;
  enabled: boolean;
  schedule: RoutineSchedule;
  githubError?: GithubProblem;
  /** Only GitHub activity after this starts it. */
  githubFrom?: number;
  /** githubFrom is on GitHub's clock; until the first answer it is on this PC's. */
  githubClock?: true;
  githubDevice?: string;
  /** A restart reads GitHub from here. */
  githubScan?: number;
  durationMinutes?: number;
  /** Conversation that created this routine in chat. Calendar/import-created
   * routines intentionally have no source, and older files migrate in place. */
  sourceThreadId?: string;
  /** The card that made it, until the person changes the routine: from then on it is their own. */
  requestMessageId?: string;
  /** A bot's one-off wake_me: set without a card, gone once it fires. */
  wake?: true;
  wakeKey?: string;
  /** Set during a webhook run, so its turn keeps the webhook guard. */
  webhook?: true;
  /** A wake set during a turn someone else started: its turn attaches no files either. */
  guest?: true;
  forGuests?: true;
  answersGuest?: true;
  /** A wake set during a turn only the owner is behind. */
  asOwner?: true;
  nextRunAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface RoutineRun {
  id: string;
  routineId: string;
  routineName: string;
  /** Snapshot the work so an edited/deleted definition cannot rewrite history. */
  prompt?: string;
  durationMinutes?: number;
  botId: string;
  runOn: RoutineRunOn;
  scheduledFor: number;
  status: RoutineRunStatus;
  manual: boolean;
  /** Why this receipt exists. Kept optional so version-1 files migrate in place. */
  triggerSource?: RoutineRunTrigger;
  webhookId?: string;
  deliveryId?: string;
  /** The pull request and the activity on it this run starts with. */
  github?: { device?: string; pull?: string; events?: string[]; watch?: GithubStart; times?: (number | null)[] };
  /** The chat the run reports to; a local run also fires there. Cloud and
   * webhook runs execute on the separate `threadId`. */
  sourceThreadId?: string;
  wake?: true;
  /** Set by a webhook run's wake, so its turn keeps the webhook guard. */
  webhook?: true;
  guest?: true;
  forGuests?: true;
  answersGuest?: true;
  asOwner?: true;
  /** A wake that rang after Wink was off at its time. */
  late?: true;
  /** A self-wake accepted for a turn in an owner chat. */
  wakeChat?: true;
  replyMessageId?: string;
  threadId?: string;
  cardMessageId?: string;
  /** The newest row of its chat as it started: what the run adds comes after it. */
  rowsAfter?: string;
  startedAt?: number;
  finishedAt?: number;
  output?: string;
  /** Human-readable reason the detached execution is waiting. */
  attention?: string;
  error?: string;
  /** The model refused its turn as too long, so no session took the words in. */
  tooLong?: true;
  /** The plan limit this run's turn hit, for its card. */
  usageLimit?: { resetsAt: number | null; driverKind: string; planModel?: boolean };
  safetyRefusal?: RoutineRunCardData["safetyRefusal"];
  cost?: number | null;
  denials?: string[];
  createdAt: number;
  seenAt?: number;
}

export interface RoutineRequestReceipt {
  requestId: string;
  messageId: string;
  botId: string;
  threadId: string;
  action: RoutineRequestOperation["action"];
  fingerprintVersion: 1;
  /** SHA-256 of the strict normalized operation carried by the card. */
  fingerprint: string;
  resultId: string;
  appliedAt: number;
}

export interface RoutineRequestCommit {
  webhook?: true;
  requestId: string;
  messageId: string;
  botId: string;
  threadId: string;
  action: RoutineRequestOperation["action"];
  fingerprintVersion: 1;
  fingerprint: string;
}

type RoutineRequestCommitFor<Action extends RoutineRequestOperation["action"]> =
  Omit<RoutineRequestCommit, "action"> & { action: Action };

export interface RoutineInput {
  name: string;
  prompt: string;
  botId: string;
  runOn?: RoutineRunOn;
  enabled?: boolean;
  schedule: RoutineSchedule;
  durationMinutes?: number;
}

// An older version keeps an interval inside a paused one-time alarm. Some intervals were saved without days.
type StoredInterval = { type: "interval"; minutes: number; weekdays?: number[] };
type StoredRoutine = Omit<Routine, "schedule"> & { schedule: RoutineSchedule | StoredInterval | { type: "once"; at: number; interval?: StoredInterval } };

function compatibleRoutine(routine: StoredRoutine): Routine {
  const schedule = "interval" in routine.schedule && routine.schedule.interval || routine.schedule;
  if (schedule.type !== "interval") return { ...routine, schedule };
  return { ...routine, schedule: { ...schedule, weekdays: cleanDays(schedule.weekdays) } };
}

/** Beside the routines file: versions without GitHub starts cannot show such a routine and drop what they do not know. */
interface GithubFile {
  version: 1;
  routines: Routine[];
  deliveries: Record<string, string[]>;
  reviewed?: Record<string, number>;
  waiting: Record<string, PullEvent[]>;
}

interface RoutineFile {
  version: 1;
  clock?: { at: number; uptime: number; zone: string; bootId?: string };
  /** The chats of runs that left the history: they stay routine chats, never the owner's own. */
  pastThreads?: string[];
  routines: StoredRoutine[];
  runs: RoutineRun[];
  /** Durable commit receipts for cross-file confirmation recovery. */
  routineRequestReceipts?: RoutineRequestReceipt[];
  /** Chat cards of earlier wakes carry the wake flag; set once, so boot never reloads threads for it. */
  wakeCardsFlagged?: true;
}

export type RoutineRequestOwner = Pick<RoutineRequestReceipt, "requestId" | "messageId" | "botId" | "threadId">;

function routineRequestOwnerKey(owner: RoutineRequestOwner): string {
  return JSON.stringify([owner.requestId, owner.messageId, owner.botId, owner.threadId]);
}

export interface RoutineManagerOptions {
  github?: GithubOptions;
  switchedOff?: (threadId: string, people: readonly string[], botId: string) => boolean;
  file?: string;
  now?: () => number;
  uptime?: () => number;
  bootId?: string;
  /** Keyed frames only: every payload on this bus is `{ kind, … }`, which
   * is what lets the server number and replay them. */
  emit?: (payload: Record<string, unknown>) => void;
  /** `threadId` is the chat a chat run fires in: another member's turn there holds a room run. */
  botState: (botId: string, threadId?: string) => "ready" | "busy" | "missing";
  createTask: (botId: string, title: string, activate: boolean, claim: (threadId: string) => void) => { threadId: string } | null;
  hasTask?: (botId: string, threadId: string) => boolean;
  startTurn: (
    botId: string,
    threadId: string,
    prompt: string,
    runOn: RoutineRunOn,
    triggerSource: RoutineRunTrigger,
    onDispatchError: (message: string) => void,
    runId: string,
  ) => Promise<void>;
  /** Settles when the lines that wait for the run's chat are in. */
  letIn?: (run: RoutineRun) => Promise<void>;
  /** A room's turns run beside the bot's own chats. */
  inRoom?: (threadId: string) => boolean;
  /** Fires a local run in its chat as a control-plane turn, below its card. */
  startChatTurn: (run: RoutineRun, line: string, onDispatchError: (message: string) => void) => Promise<void>;
  interruptTurn?: (botId: string, threadId: string, runOn: RoutineRunOn, turnId?: string) => Promise<void>;
  /** Projects every durable transition into the source conversation and says where the card landed. */
  onRunChanged?: (run: RoutineRun) => { threadId: string; messageId: string; lastRowId?: string } | null | void;
  /** False when a hidden wake left nothing to see in its chat. */
  wakeShown?: (run: RoutineRun) => boolean;
  onRunFailed?: (run: RoutineRun) => void;
  /** True while a run is moving to another subscription between attempts. */
  isRunHeld?: (runId: string) => boolean;
  onRunCancelled?: (run: RoutineRun) => void;
  onRemoved?: (routine: Routine) => void;
  /** Rides the 10-second timer only, not the event-driven ticks. */
  onInterval?: () => void;
}

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const CATCH_UP_MS = 12 * 60 * 60_000;
const MAX_RUNS = 2_000;
const RESTARTED = "Wink restarted while this alarm was running";
const GITHUB_RUNS_KEPT = 200;
const GITHUB_POLL_MS = 60_000;
const GITHUB_OVERLAP_MS = 180_000;
const GITHUB_SCAN_SAVE_MS = 600_000;
const GITHUB_SLOW_MAX_MS = 3_600_000;
const ROUTINE_REQUEST_ACTIONS = new Set<RoutineRequestOperation["action"]>([
  "create",
  "update",
  "pause",
  "resume",
  "run_now",
  "delete",
]);

function isRoutineRequestAction(value: unknown): value is RoutineRequestOperation["action"] {
  return typeof value === "string" && ROUTINE_REQUEST_ACTIONS.has(value as RoutineRequestOperation["action"]);
}

function cleanDays(days: unknown): number[] {
  if (!Array.isArray(days)) return ALL_DAYS;
  const out = [...new Set(days.filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
  return out.length ? out : ALL_DAYS;
}

function badSchedule(field: PropertyKey | undefined, message: string) {
  const path = field ? `schedule.${String(field)}` : "schedule";
  return Object.assign(new Error(`${path} - ${message}`), { status: 400 });
}

function cleanSchedule(schedule: RoutineSchedule): RoutineSchedule {
  if (schedule?.type === "github") {
    const parsed = githubSchedule.safeParse(schedule);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw badSchedule(issue?.path[0], issue?.message ?? "Choose a GitHub repository");
    }
    return parsed.data;
  }
  if (schedule?.type === "once") {
    const at = Number(schedule.at);
    if (!Number.isFinite(at)) throw badSchedule("at", "Choose a valid date and time");
    return { type: "once", at };
  }
  if (schedule?.type === "daily") {
    const time = String(schedule.time ?? "");
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw badSchedule("time", "Time must use HH:MM");
    return { type: "daily", time, weekdays: cleanDays(schedule.weekdays) };
  }
  if (schedule?.type === "interval") {
    const minutes = Number(schedule.minutes);
    if (!Number.isSafeInteger(minutes) || minutes < 1) throw badSchedule("minutes", "An interval must be a whole number of minutes");
    return { type: "interval", minutes, weekdays: cleanDays(schedule.weekdays) };
  }
  throw badSchedule("type", "Choose a supported schedule");
}

/** Next occurrence in this computer's timezone, strictly after `after`. */
export function nextOccurrence(schedule: RoutineSchedule, after: number): number | null {
  if (schedule.type === "github") return null;
  if (schedule.type === "once") return schedule.at > after ? schedule.at : null;
  if (schedule.type === "interval") {
    const next = new Date(after + schedule.minutes * 60_000);
    for (let day = 0; day < 7; day++) {
      if (schedule.weekdays.includes(next.getDay())) return next.getTime();
      next.setDate(next.getDate() + 1);
      next.setHours(0, 0, 0, 0);
    }
    return null;
  }
  const [hour, minute] = schedule.time.split(":").map(Number);
  const weekdays = new Set(cleanDays(schedule.weekdays));
  for (let offset = 0; offset <= 8; offset++) {
    const d = new Date(after);
    d.setDate(d.getDate() + offset);
    d.setHours(hour, minute, 0, 0);
    // setHours picks the first copy. Only a clock already in the second can ask for its later minutes.
    if (!offset && d.getTime() <= after) {
      const shift = new Date(after).getTimezoneOffset() - d.getTimezoneOffset();
      if (shift > 0) d.setTime(d.getTime() + shift * 60_000);
    }
    if (d.getTime() > after && weekdays.has(d.getDay())) return d.getTime();
  }
  return null;
}

/** The newest due time at or before `now`, walked from a due time of the schedule, and the one after it. */
function latestDue(schedule: RoutineSchedule, from: number, now: number): { due: number; next: number | null } {
  let due = from;
  for (;;) {
    const next = nextOccurrence(schedule, due);
    if (next === null || next > now) return { due, next };
    due = next;
  }
}

/** False on a day the interval leaves out. */
function runsOn(schedule: RoutineSchedule, now: number): boolean {
  return schedule.type !== "interval" || schedule.weekdays.includes(new Date(now).getDay());
}

function sanitizeInput(input: RoutineInput): Omit<Routine, "id" | "createdAt" | "updatedAt" | "nextRunAt"> {
  const name = String(input.name ?? "").trim().slice(0, 80);
  const prompt = String(input.prompt ?? "").trim().slice(0, 20_000);
  const botId = String(input.botId ?? "").trim();
  if (!name) throw new Error("Give the routine a name");
  if (!prompt) throw new Error("Tell the bot what to do");
  if (!botId) throw new Error("Choose a bot");
  const runOn = input.runOn ?? "maus";
  if (runOn !== "maus" && runOn !== "cloud") throw new Error("Choose where this routine runs");
  const rawDuration = input.durationMinutes == null ? undefined : Math.max(1, Math.round(Number(input.durationMinutes)));
  return {
    name,
    prompt,
    botId,
    runOn,
    enabled: input.enabled !== false,
    schedule: cleanSchedule(input.schedule),
    ...(rawDuration !== undefined && Number.isFinite(rawDuration) ? { durationMinutes: rawDuration } : {}),
  };
}

/** Held user sends count as busy, so the user's own lines go first. */
export function routineBotState(input: { exists: boolean; activeTurn: boolean; queuedSends: boolean }): "ready" | "busy" | "missing" {
  if (!input.exists) return "missing";
  return input.activeTurn || input.queuedSends ? "busy" : "ready";
}

/** Local runs ring in their chat; cloud and webhook runs keep a detached task. */
function firesInChat(run: RoutineRun): boolean {
  return (run.runOn ?? "maus") === "maus" && run.triggerSource !== "webhook";
}

const isActive = (run: RoutineRun) => ["queued", "running", "waiting"].includes(run.status);
const queuedSlot = (run: RoutineRun) => run.status === "queued" && !run.manual && (run.triggerSource ?? "schedule") === "schedule";

/** A wake has no limit: nobody picked one, and a cut mid-work loses what the bot was doing. */
function expired(run: RoutineRun, now: number): boolean {
  return !run.wake && (run.status === "running" || run.status === "waiting") &&
    run.startedAt != null && run.durationMinutes != null &&
    now >= run.startedAt + run.durationMinutes * 60_000;
}

const WAKE_RETRY_MINUTES = [1, 2, 5, 10, 30] as const;
const PERMANENT_WAKE_ERRORS = new Set([
  "cancelled",
  "The alarm's chat no longer exists",
  "The alarm's room is no longer available",
]);

function isBusyRejection(error: Error): boolean {
  return "code" in error && error.code === "BOT_BUSY";
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function routineFireLine(run: Pick<RoutineRun, "routineName" | "scheduledFor">, prompt: string): string {
  const at = new Date(run.scheduledFor);
  const time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  return `[Routine] ${run.routineName} fired at ${time} ${DAYS[at.getDay()]} ${MONTHS[at.getMonth()]} ${at.getDate()}: ${prompt}`;
}

export function routinePromptLine(run: Pick<RoutineRun, "wake" | "routineName" | "scheduledFor" | "late">, prompt: string, now: number): string {
  return run.wake ? wakeFireLine(run, prompt, now) : routineFireLine(run, prompt);
}

export function routineRunCard(run: RoutineRun): RoutineRunCardData {
  const visibleSummary = run.status === "waiting" ? run.attention : run.output;
  const summary = visibleSummary ? visibleSummary.slice(0, 2_000) : undefined;
  const error = run.error ? run.error.slice(0, 500) : undefined;
  const card: RoutineRunCardData = {
    runId: run.id,
    routineId: run.routineId,
    routineName: run.routineName,
    status: run.status,
    runOn: run.runOn ?? "maus",
    scheduledFor: run.scheduledFor,
  };
  if (run.prompt) card.instruction = (run.github ? githubTask(run.prompt) : run.prompt).slice(0, 2_000);
  if (run.startedAt) card.startedAt = run.startedAt;
  if (run.finishedAt) card.finishedAt = run.finishedAt;
  if (run.threadId) card.executionThreadId = run.threadId;
  if (run.wake) {
    if (run.status === "failed" && run.error === RESTARTED) delete card.instruction;
    else card.wake = true;
  }
  if (summary) card.summary = summary;
  if (error) card.error = error;
  if (run.github) card.outside = true;
  if (run.status === "failed" && run.usageLimit) card.usageLimit = run.usageLimit;
  if (run.status === "failed" && run.safetyRefusal) card.safetyRefusal = run.safetyRefusal;
  return card;
}

export class RoutineManager {
  private readonly file: string;
  private readonly now: () => number;
  private readonly uptime?: () => number;
  private observeClock?: () => number | undefined;
  private zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  private readonly options: RoutineManagerOptions;
  private routines: Routine[] = [];
  private runs: RoutineRun[] = [];
  private unsavedChatStop = false;
  // Provider identities are local to this process. A later wake can reuse the same chat.
  private readonly turnIds = new WeakMap<RoutineRun, string>();
  private readonly wakeRetries = new Map<string, { failures: number; nextAt: number }>();
  /** Queued chat runs whose chat takes lines in, true once they are in. */
  private readonly lettingIn = new Map<string, boolean>();
  private readonly removedRoutineIds = new Set<string>();
  private routineRequestReceipts: RoutineRequestReceipt[] = [];
  private wakeCardsFlagged = false;
  /** Files that were there but did not load; the first save moves each aside instead of writing over it. */
  private readonly unloaded = new Set<string>();
  private readonly githubFile: string;
  private githubSaved = "";
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private ticking = false;
  /** A chat finished taking lines in during a sweep: its run goes in the next one, right after. */
  private sweepAgain = false;
  private readonly github: GithubReader;
  private githubDeliveries: Record<string, string[]> = {};
  private githubReviewed: Record<string, number> = {};
  /** Activity that waits for the run before it on its pull request, or for the hour. */
  private githubWaiting: Record<string, PullEvent[]> = {};
  private pastThreads: string[] = [];
  private readonly githubScans = new Map<string, number>();
  /** Starts the other PCs have had a pass to hear of. */
  private githubTold = new Set<string>();
  private githubSlowed = 0;
  private polling = false;
  private nextPoll = 0;

  constructor(options: RoutineManagerOptions) {
    this.options = options;
    this.uptime = options.uptime ?? (options.now ? undefined : () => Math.floor(systemUptime() * 1000));
    this.file = options.file ?? join(DATA_DIR, "routines.json");
    this.githubFile = this.file.replace(/(\.json)?$/, "-github.json");
    this.githubSaved = this.githubJson();
    let clock: RoutineFile["clock"];
    try {
      const disk = JSON.parse(readFileSync(this.file, "utf8")) as Partial<RoutineFile>;
      clock = disk.clock;
      this.routines = Array.isArray(disk.routines)
        ? disk.routines.map((routine) => ({
            ...compatibleRoutine(routine),
            runOn: routine.runOn ?? "maus",
            sourceThreadId: persistedSourceThreadId.parse(routine.sourceThreadId),
          }))
        : [];
      this.runs = Array.isArray(disk.runs)
        ? disk.runs.map((run) => ({
            ...run,
            runOn: run.runOn ?? "maus",
            sourceThreadId: persistedSourceThreadId.parse(run.sourceThreadId),
          }))
        : [];
      this.pastThreads = disk.pastThreads ?? [];
      this.wakeCardsFlagged = disk.wakeCardsFlagged === true;
      this.routineRequestReceipts = Array.isArray(disk.routineRequestReceipts)
        ? disk.routineRequestReceipts.filter((receipt): receipt is RoutineRequestReceipt =>
            typeof receipt?.requestId === "string" &&
            typeof receipt?.messageId === "string" &&
            typeof receipt?.botId === "string" &&
            typeof receipt?.threadId === "string" &&
            isRoutineRequestAction(receipt?.action) &&
            receipt?.fingerprintVersion === 1 &&
            typeof receipt?.fingerprint === "string" && /^[a-f0-9]{64}$/.test(receipt.fingerprint) &&
            typeof receipt?.resultId === "string" &&
            Number.isFinite(receipt?.appliedAt)
          )
        : [];
    } catch (error) {
      this.routines = [];
      this.runs = [];
      this.routineRequestReceipts = [];
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) this.unloaded.add(this.file);
    }
    const wall = options.now ?? Date.now;
    const up = this.uptime;
    if (up) {
      const elapsed = up();
      const next = () => this.routines.reduce((at, r) => r.enabled && r.nextRunAt ? Math.min(at, r.nextRunAt) : at, Infinity);
      const at = wall();
      const boot = at - elapsed;
      const minute = at - at % 60_000;
      const overnight = clock && clock.at < new Date(boot).setHours(0, 0, 0, 0);
      const dueNow = () => this.routines.some(({ enabled, schedule, nextRunAt, wake }) => {
        if (!enabled || !nextRunAt || nextRunAt > at) return false;
        if (overnight && (wake || at - nextRunAt <= CATCH_UP_MS)) return true;
        if (schedule.type === "interval") return runsOn(schedule, at) && (at - nextRunAt) % (schedule.minutes * 60_000) < 60_000;
        return nextOccurrence(schedule, minute - 1) === minute;
      });
      // Time and uptime alone can look identical after a reboot and a forward clock jump.
      const sameBoot = clock?.bootId && options.bootId ? clock.bootId === options.bootId : undefined;
      const continuous = clock && Number.isFinite(clock.at) && clock.uptime >= 0 && clock.uptime <= elapsed &&
        (sameBoot ?? !(boot > clock.at && (boot < next() || dueNow())));
      const original = clock && continuous ? clock.at - clock.uptime : boot;
      let origin = original;
      this.now = () => origin + up();
      let correction = boot < original ? { base: boot, at, startup: true } : undefined;
      this.observeClock = () => {
        const elapsed = up();
        const at = wall();
        const due = next();
        // A jump across a deadline is not elapsed time. A correction seen before it can carry us to it.
        const previous = origin;
        let since = at;
        const matches = (base: number) => Math.round((at - elapsed - base) / 1000) === 0;
        if (matches(original)) origin = original;
        else if (correction && matches(correction.base)) {
          const from = correction.at;
          // Startup and the first sweep can be adjacent. Only a deadline between the two clocks needs deciding then.
          if (!correction.startup || origin + elapsed >= due || this.routines.some(r => (this.earlierRun(r, from) ?? Infinity) <= at)) {
            origin = correction.base;
            if (origin < previous) since = from;
          }
        }
        correction = at < due && origin + elapsed < due ? { base: at - elapsed, at, startup: false } : undefined;
        return Math.round((origin - previous) / 1000) !== 0 ? since : undefined;
      };
    } else this.now = wall;
    this.github = new GithubReader(options.github?.gh, this.now);
    this.zone = clock?.zone ?? this.zone;
    const now = this.now();
    for (const routine of this.routines) routine.nextRunAt = this.earlierRun(routine, now) ?? routine.nextRunAt;
    try {
      const raw = readFileSync(this.githubFile, "utf8");
      const disk = JSON.parse(raw) as GithubFile;
      this.routines = [...disk.routines, ...this.routines].sort((a, b) => b.createdAt - a.createdAt);
      this.githubDeliveries = disk.deliveries;
      this.githubReviewed = disk.reviewed ?? {};
      this.githubWaiting = disk.waiting;
      this.githubSaved = raw;
      for (const run of this.runs) if (run.github?.events) this.dropWaiting(run.routineId, run.github.events);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) this.unloaded.add(this.githubFile);
    }
    const stopList = this.file + ".stopped";
    let withdrawn: string[] = [];
    try {
      withdrawn = z.array(z.string()).parse(JSON.parse(readFileSync(stopList, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.unloaded.add(stopList);
    }
    const unread = this.unloaded.has(stopList);
    // Runs that did not load cannot be stopped, so the list waits for a start that has them.
    if ((withdrawn.length || unread) && !this.unloaded.has(this.file)) {
      for (const run of this.runs) {
        // Only a group's Stop writes the list. When it cannot be read, any group alarm still waiting may be on it.
        if (unread && run.status === "queued" && firesInChat(run) && run.sourceThreadId && this.options.inRoom?.(run.sourceThreadId)) {
          this.markCancelled(run);
          this.notifyRunChanged(run);
        } else if (withdrawn.includes(run.id) && isActive(run)) this.markCancelled(run);
      }
      saveOnStartup(() => {
        this.save();
        if (unread) setAsideFile(stopList);
        else rmSync(stopList, { force: true });
      });
    }
    // A local process cannot still own these turns after a full restart.
    const recovered: RoutineRun[] = [];
    for (const run of this.runs) {
      if (run.status === "running" || run.status === "waiting") {
        run.status = "failed";
        run.error = RESTARTED;
        run.attention = undefined;
        run.finishedAt = this.now();
        recovered.push({ ...run });
      }
    }
    if (recovered.length > 0) {
      for (const run of recovered) this.notifyRunChanged(run);
      if (saveOnStartup(() => this.save())) {
        for (const run of recovered) this.options.onRunFailed?.(run);
      }
    }
    // A stop after advancing the schedule can leave the card unwritten or its id unsaved.
    for (const run of this.runs) if (run.status === "missed" && !run.cardMessageId) saveOnStartup(() => this.emitRun(run));
  }

  listRoutines(): Routine[] {
    return this.routines.map((r) => ({ ...r, schedule: { ...r.schedule } }));
  }

  /** Once per file: gives the chat card of each earlier wake the flag, then never touches a thread again. */
  flagWakeCards(chats: { routineRunRow(threadId: string, runId: string): Message | undefined; patchMessage(threadId: string, id: string, patch: Partial<Message>): unknown }) {
    if (this.wakeCardsFlagged) return;
    const wakes = this.runs.filter((run) => run.wake && run.sourceThreadId && run.error !== RESTARTED);
    for (const run of wakes) {
      const row = chats.routineRunRow(run.sourceThreadId!, run.id);
      if (row?.routineRun && !row.routineRun.wake) chats.patchMessage(run.sourceThreadId!, row.id, { routineRun: { ...row.routineRun, wake: true } });
    }
    this.wakeCardsFlagged = true;
    if (wakes.length) this.save();
  }

  listRuns(from?: number, to?: number): RoutineRun[] {
    return this.runs
      .filter((r) => (from == null || r.scheduledFor >= from) && (to == null || r.scheduledFor <= to))
      .sort((a, b) => b.scheduledFor - a.scheduledFor)
      .map((r) => ({ ...r }));
  }

  getRun(id: string): RoutineRun | undefined {
    const run = this.runs.find((candidate) => candidate.id === id);
    return run ? { ...run } : undefined;
  }

  /** A chat's alarms that the model refused and the bot has not answered since, by row, as they rang. */
  refusedIn(rows: Message[]): Array<{ id: string; text: string }> {
    if (!this.runs.some((run) => run.tooLong)) return [];
    const cards = pathRows(rows, isRoutineRow);
    if (!cards.length) return [];
    const answered = rows.findLast((row) => row.role === "bot" && row.kind === "text" && !row.quick && !row.roomEcho)?.at ?? 0;
    return cards.flatMap(({ id, routineRun }) => {
      const run = routineRun && this.runs.find((run) => run.id === routineRun.runId);
      return run?.tooLong && run.prompt && firesInChat(run) && run.finishedAt! > answered ? [{ id, text: routinePromptLine(run, run.prompt, run.startedAt!) }] : [];
    });
  }

  /** The chats runs were given, also of runs that left the history. */
  runThreads(): string[] {
    return [...this.pastThreads, ...this.runs.flatMap((run) => run.threadId ? [run.threadId] : [])];
  }

  /** The routine this chat is a run of, or is running now. */
  routineOf(botId: string, threadId: string): string | undefined {
    return this.runs.findLast((run) => run.botId === botId &&
      (run.threadId ? run.threadId === threadId : run.sourceThreadId === threadId && ["running", "waiting"].includes(run.status)))?.routineId;
  }

  routinePrompt(routineId: string): string | undefined {
    return this.routines.find((candidate) => candidate.id === routineId)?.prompt;
  }

  /** True while a run is live, within its time limit, and its routine has not been deleted. */
  isRunLive(id: string): boolean {
    const run = this.runs.find((candidate) => candidate.id === id);
    if (!run || !["running", "waiting"].includes(run.status)) return false;
    if (this.removedRoutineIds.has(run.routineId)) return false;
    return !expired(run, this.now());
  }

  /** Settles a run whose attempt ended and could not move to another subscription. */
  failHeldRun(id: string): RoutineRun | null {
    const run = this.runs.find((candidate) => candidate.id === id);
    if (!run || !["running", "waiting"].includes(run.status)) return null;
    if (expired(run, this.now())) {
      void this.cancelRun(id);
      return null;
    }
    this.failRun(run, run.error ?? "The bot did not complete this run");
    queueMicrotask(() => void this.tick());
    return { ...run };
  }

  /** Preparation can span the deadline between sweeps. Check just before dispatch too. */
  checkCancelled(id: string): boolean {
    const run = this.runs.find((candidate) => candidate.id === id);
    if (!run) return true;
    if (expired(run, this.now()) || (["running", "waiting"].includes(run.status) && this.removedRoutineIds.has(run.routineId) && this.options.isRunHeld?.(run.id) === true)) {
      void this.cancelRun(id);
    }
    return run.status === "cancelled";
  }

  activeRunForBot(botId: string): RoutineRun | null {
    const run = this.runs.find(
      (candidate) => candidate.botId === botId && ["running", "waiting"].includes(candidate.status),
    );
    return run ? { ...run } : null;
  }

  /** The chat whose waiting lines go in before a run of this bot starts there. */
  lettingInto(botId: string): string | undefined {
    return this.runs.find((run) => run.botId === botId && run.status === "queued" && this.lettingIn.has(run.id))?.sourceThreadId;
  }

  commitWakeChat(id: string, threadId: string): boolean {
    const run = this.runs.find((candidate) => candidate.id === id);
    if (!run?.wake || run.wakeChat || run.status !== "running" || run.sourceThreadId !== threadId) return false;
    this.saveRun(run, { wakeChat: true });
    this.options.emit?.({ kind: "routine.run", run: { ...run } });
    return true;
  }

  unseenWakeChat(id: string): RoutineRun | undefined {
    const run = this.runs.find((candidate) => candidate.id === id);
    if (run?.wakeChat && !run.seenAt && ["running", "waiting", "completed"].includes(run.status)) return { ...run };
  }

  routineRequestReceipt(requestId: string): RoutineRequestReceipt | null {
    const receipt = this.routineRequestReceipts.find((candidate) => candidate.requestId === requestId);
    return receipt ? { ...receipt } : null;
  }

  /** Small startup index used to locate only transcripts that may need
   * cross-file commit recovery. Most launches have no receipts and therefore
   * do not read or cache any transcript for this feature. */
  routineRequestReceiptOwners(): RoutineRequestOwner[] {
    return this.routineRequestReceipts.map(({ requestId, messageId, botId, threadId }) => ({
      requestId,
      messageId,
      botId,
      threadId,
    }));
  }

  /** Once the transcript card is durably settled, its scheduler receipt is
   * redundant. Unsettled receipts are intentionally never count-evicted: an
   * actionable card may survive indefinitely and must retain its exact-once
   * recovery record for the same lifetime. */
  forgetRoutineRequestReceipt(request: RoutineRequestCommit): boolean {
    const receipt = this.matchingRoutineRequestReceipt(request);
    if (!receipt) return false;
    const index = this.routineRequestReceipts.indexOf(receipt);
    this.commitMutation(() => {
      this.routineRequestReceipts.splice(index, 1);
    });
    return true;
  }

  forgetRoutineRequestReceiptsForThread(threadId: string): number {
    const kept = this.routineRequestReceipts.filter((receipt) => receipt.threadId !== threadId);
    const removed = this.routineRequestReceipts.length - kept.length;
    if (removed === 0) return 0;
    this.commitMutation(() => {
      this.routineRequestReceipts = kept;
    });
    return removed;
  }

  /** Drop only receipts whose confirmation transcript no longer exists.
   * Reachable open cards retain exact-once recovery for their full lifetime. */
  reconcileRoutineRequestReceipts(reachable: readonly RoutineRequestOwner[]): number {
    const keys = new Set(reachable.map(routineRequestOwnerKey));
    const kept = this.routineRequestReceipts.filter((receipt) => keys.has(routineRequestOwnerKey(receipt)));
    const removed = this.routineRequestReceipts.length - kept.length;
    if (removed === 0) return 0;
    this.commitMutation(() => {
      this.routineRequestReceipts = kept;
    });
    return removed;
  }

  isActiveThread(threadId: string): boolean {
    return this.runs.some(
      (run) => run.threadId === threadId && ["running", "waiting"].includes(run.status),
    );
  }

  create(input: RoutineInput, request?: RoutineRequestCommitFor<"create"> & { requestedBy?: string[] }, wake?: { key?: string; threadId: string; webhook?: boolean; guest?: boolean; forGuests?: boolean; answersGuest?: boolean; asOwner?: boolean }): Routine {
    if (request) {
      const receipt = this.matchingRoutineRequestReceipt(request);
      if (receipt) {
        const committed = this.routines.find((routine) => routine.id === receipt.resultId);
        if (committed) return { ...committed, schedule: { ...committed.schedule } };
        throw new Error("This routine request was already applied");
      }
    }
    const clean = sanitizeInput(input);
    if (this.options.botState(clean.botId) === "missing") throw new Error("That bot no longer exists");
    const at = this.now();
    const routine: Routine = {
      id: randomUUID(),
      ...clean,
      // Only a confirmed chat card supplies `request`; the public calendar
      // API cannot choose an arbitrary transcript as a reporting target.
      sourceThreadId: request?.threadId ?? wake?.threadId,
      ...(request && { requestMessageId: request.messageId }),
      ...(request?.webhook && { webhook: true }),
      ...(request?.requestedBy && { requestedBy: request.requestedBy }),
      ...(clean.schedule.type === "github" && { githubFrom: at, githubDevice: this.options.github?.device }),
      nextRunAt: clean.enabled ? this.initialOccurrence(clean.schedule, at) : null,
      createdAt: at,
      updatedAt: at,
    };
    if (wake) {
      routine.wake = true;
      if (wake.key) routine.wakeKey = wake.key;
      if (wake.webhook) routine.webhook = true;
      if (wake.guest) routine.guest = true;
      if (wake.forGuests) routine.forGuests = true;
      if (wake.answersGuest) routine.answersGuest = true;
      if (wake.asOwner) routine.asOwner = true;
    }
    this.commitMutation(() => {
      this.routines.unshift(routine);
      if (request) this.rememberRoutineRequest(request, routine.id, at);
    });
    this.emitRoutine(routine);
    return { ...routine, schedule: { ...routine.schedule } };
  }

  update(
    id: string,
    patch: Partial<RoutineInput>,
    request?: RoutineRequestCommitFor<"update" | "pause" | "resume">,
  ): Routine | null {
    if (request) {
      const receipt = this.matchingRoutineRequestReceipt(request);
      if (receipt) {
        const committed = this.routines.find((routine) => routine.id === receipt.resultId);
        return committed ? { ...committed, schedule: { ...committed.schedule } } : null;
      }
    }
    const routine = this.routines.find((r) => r.id === id);
    if (!routine) return null;
    const now = this.now();
    const clean = sanitizeInput({
      name: patch.name ?? routine.name,
      prompt: patch.prompt ?? routine.prompt,
      botId: patch.botId ?? routine.botId,
      runOn: patch.runOn ?? routine.runOn,
      enabled: patch.enabled ?? routine.enabled,
      schedule: patch.schedule ?? routine.schedule,
      durationMinutes: patch.durationMinutes ?? routine.durationMinutes,
    });
    if (this.options.botState(clean.botId) === "missing") throw new Error("That bot no longer exists");
    const cancelledRuns: RoutineRun[] = [];
    this.commitMutation(() => {
      if (clean.schedule.type !== "github") {
        delete this.githubWaiting[id];
        delete routine.githubFrom;
        delete routine.githubClock;
        delete routine.githubDevice;
        delete routine.githubScan;
        delete routine.githubError;
      } else if (!routine.enabled || !clean.enabled || routine.botId !== clean.botId ||
          routine.schedule.type !== "github" || routine.schedule.repo !== clean.schedule.repo || routine.schedule.event !== clean.schedule.event) {
        delete this.githubWaiting[id];
        routine.githubFrom = now;
        delete routine.githubClock;
        routine.githubDevice ??= this.options.github?.device;
        delete routine.githubError;
      }
      Object.assign(routine, clean, {
        ...(request?.webhook && request.action === "update" && { webhook: true }),
        nextRunAt: clean.enabled ? this.initialOccurrence(clean.schedule, now) : null,
        // `updatedAt` doubles as the optimistic revision on durable routine
        // confirmation cards. Keep it monotonic even for two writes in one ms.
        updatedAt: Math.max(now, routine.updatedAt + 1),
      });
      delete routine.requestMessageId;
      if (patch.enabled === false) {
        for (const run of this.runs) {
          if (run.routineId !== routine.id || run.status !== "queued") continue;
          run.status = "cancelled";
          run.attention = undefined;
          run.finishedAt = this.now();
          run.error = "The alarm was paused before this run started";
          cancelledRuns.push(run);
        }
      }
      if (request) this.rememberRoutineRequest(request, routine.id, now);
    });
    for (const run of cancelledRuns) this.emitRun(run);
    this.emitRoutine(routine);
    return { ...routine, schedule: { ...routine.schedule } };
  }

  remove(id: string, request?: RoutineRequestCommitFor<"delete">): boolean {
    if (request) {
      const receipt = this.matchingRoutineRequestReceipt(request);
      if (receipt) {
        return true;
      }
    }
    const at = this.routines.findIndex((r) => r.id === id);
    if (at === -1) return false;
    const routine = this.routines[at]!;
    const cancelledRuns: RoutineRun[] = [];
    const interruptedRuns: RoutineRun[] = [];
    this.commitMutation(() => {
      this.routines.splice(at, 1);
      delete this.githubWaiting[id];
      delete this.githubDeliveries[id];
      this.githubScans.delete(id);
      for (const run of this.runs) {
        if (run.routineId !== id) continue;
        const queued = run.status === "queued";
        const held = ["running", "waiting"].includes(run.status) && this.options.isRunHeld?.(run.id) === true;
        if (!queued && !held) continue;
        run.status = "cancelled";
        run.attention = undefined;
        run.finishedAt = this.now();
        cancelledRuns.push(run);
        if (held) interruptedRuns.push(run);
      }
      if (request) this.rememberRoutineRequest(request, id, this.now());
    });
    this.removedRoutineIds.add(id);
    const interruptedTurns = interruptedRuns.map((run) => ({ run, turnId: this.turnIds.get(run) }));
    for (const run of cancelledRuns) {
      this.turnIds.delete(run);
      this.wakeRetries.delete(run.id);
      this.options.onRunCancelled?.({ ...run });
      this.emitRun(run);
    }
    for (const { run, turnId } of interruptedTurns) {
      const threadId = runThread(run);
      if (threadId) void this.options.interruptTurn?.(run.botId, threadId, run.runOn ?? "maus", turnId).catch(() => {});
    }
    if (interruptedRuns.length) queueMicrotask(() => void this.tick());
    this.options.emit?.({ kind: "routine.deleted", routineId: id });
    this.options.onRemoved?.(routine);
    return true;
  }

  /** The person's other PC keeps this routine. A run that has started here ends as usual. */
  giveUp(id: string): void {
    const waiting = this.runs.filter((run) => run.routineId === id && run.status === "queued" && !run.manual).map((run) => run.id);
    this.commitMutation(() => {
      this.routines = this.routines.filter((routine) => routine.id !== id);
      delete this.githubWaiting[id];
      delete this.githubDeliveries[id];
      this.githubScans.delete(id);
      for (const run of this.runs) if (waiting.includes(run.id)) Object.assign(run, { status: "cancelled", finishedAt: this.now() });
    });
    for (const run of this.runs) if (waiting.includes(run.id)) this.emitRun(run);
    this.options.emit?.({ kind: "routine.deleted", routineId: id });
  }

  disableForBot(botId: string) {
    const routines = this.routines.filter(routine => routine.botId === botId && routine.enabled);
    const active = this.runs.filter(run => run.botId === botId && isActive(run))
      .map(run => ({ run, threadId: run.status === "queued" ? run.threadId : runThread(run), turnId: this.turnIds.get(run) }));
    if (!routines.length && !active.length) return;
    this.commitMutation(() => {
      for (const routine of routines) {
        routine.enabled = false;
        routine.nextRunAt = null;
        routine.updatedAt = Math.max(this.now(), routine.updatedAt + 1);
      }
      for (const { run } of active) {
        run.status = "cancelled";
        run.attention = undefined;
        run.finishedAt = this.now();
        run.error = "The assigned bot was deleted";
      }
    });
    for (const routine of routines) this.emitRoutine(routine);
    for (const { run, threadId, turnId } of active) {
      this.turnIds.delete(run);
      this.wakeRetries.delete(run.id);
      this.options.onRunCancelled?.({ ...run });
      this.emitRun(run);
      if (threadId) void this.options.interruptTurn?.(run.botId, threadId, run.runOn ?? "maus", turnId).catch(() => {});
    }
  }

  runNow(id: string, request?: RoutineRequestCommitFor<"run_now">): RoutineRun | null {
    if (request) {
      const receipt = this.matchingRoutineRequestReceipt(request);
      if (receipt) {
        const committed = this.runs.find((run) => run.id === receipt.resultId);
        return committed ? { ...committed } : null;
      }
    }
    const routine = this.routines.find((r) => r.id === id);
    if (!routine) return null;
    const existing = activeRunForRoutine(this.runs, id);
    if (existing) {
      if (request) {
        this.commitMutation(() => {
          this.rememberRoutineRequest(request, existing.id, this.now());
        });
      }
      return { ...existing };
    }
    let run!: RoutineRun;
    this.commitMutation(() => {
      run = this.newRun(routine, this.now(), true);
      // A chat-confirmed "run now" reports back to the conversation that
      // invoked this one run. It must not silently rebind future schedules.
      if (request) run.sourceThreadId = request.threadId;
      if (request?.webhook) run.webhook = true;
      if (request) this.rememberRoutineRequest(request, run.id, this.now());
    });
    this.emitRun(run);
    queueMicrotask(() => void this.tick());
    return { ...run };
  }

  stopChatRuns(threadId: string): void {
    const runs = this.runs.filter(run => isActive(run) && firesInChat(run) && run.sourceThreadId === threadId);
    if (!runs.length && !this.unsavedChatStop) return;
    for (const run of runs) this.markCancelled(run);
    this.unsavedChatStop = true;
    try {
      this.save();
    } catch (error) {
      this.write(this.file + ".stopped", JSON.stringify(this.runs.filter(run => run.status === "cancelled").map(run => run.id)));
      throw error;
    }
    for (const run of runs) this.notifyCancelled(run);
    queueMicrotask(() => void this.tick());
  }

  private dropPassedSlots(queued: readonly RoutineRun[]) {
    if (queued.length < 2) return;
    const latest = new Map<string, RoutineRun>();
    const passed: RoutineRun[] = [];
    for (const run of queued) {
      if (!queuedSlot(run) || this.routines.find(r => r.id === run.routineId)?.schedule.type !== "interval") continue;
      const earlier = latest.get(run.routineId);
      if (earlier) passed.push(earlier);
      latest.set(run.routineId, run);
    }
    if (!passed.length) return;
    this.commitMutation(() => passed.forEach(run => this.markCancelled(run)));
    for (const run of passed) this.notifyCancelled(run);
  }

  private markCancelled(run: RoutineRun) {
    run.status = "cancelled";
    run.attention = undefined;
    run.finishedAt = this.now();
  }

  private notifyCancelled(run: RoutineRun) {
    this.turnIds.delete(run);
    this.wakeRetries.delete(run.id);
    this.options.onRunCancelled?.({ ...run });
    this.emitRun(run);
  }

  async cancelRun(id: string, interrupt = true): Promise<RoutineRun | null> {
    const run = this.runs.find((r) => r.id === id);
    if (!run || !["queued", "running", "waiting"].includes(run.status)) return null;
    const threadId = run.status === "queued" ? undefined : runThread(run);
    const turnId = this.turnIds.get(run);
    this.commitMutation(() => this.markCancelled(run));
    this.notifyCancelled(run);
    if (interrupt && threadId) await this.options.interruptTurn?.(run.botId, threadId, run.runOn ?? "maus", turnId).catch(() => {});
    queueMicrotask(() => void this.tick());
    return { ...run };
  }

  markSeen(id: string): RoutineRun | null {
    const run = this.runs.find((r) => r.id === id);
    if (!run) return null;
    if (!run.seenAt) {
      this.commitMutation(() => { run.seenAt = this.now(); });
      // seen only settles the ring; the card and unread stay put
      this.options.emit?.({ kind: "routine.run", run: { ...run } });
    }
    return { ...run };
  }

  start() {
    if (this.timer) return;
    this.stopped = false;
    void this.tick();
    void this.pollGithub();
    this.timer = setInterval(() => {
      void this.tick();
      void this.pollGithub();
      this.options.onInterval?.();
    }, 10_000);
    this.timer.unref?.();
  }

  /** What still waits stays queued in the file: the next start rings it. */
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.stopped = true;
  }

  private isForeign(device: string | undefined): boolean {
    const here = this.options.github?.device;
    return Boolean(here && device && device !== here);
  }

  /** What starts on GitHub activity on this PC. */
  githubStarts(): GithubStart[] {
    return this.routines.flatMap((routine) => routine.enabled && routine.schedule.type === "github" && routine.githubClock && !this.isForeign(routine.githubDevice)
      ? [{ botId: routine.botId, repo: routine.schedule.repo, event: routine.schedule.event, from: routine.githubFrom ?? routine.createdAt }]
      : []);
  }

  async pollGithub(): Promise<void> {
    const options = this.options.github;
    if (!options) return;
    // A new watch cannot publish an empty list while getting its start time.
    if (!this.routines.some(r => r.enabled && r.schedule.type === "github" && !r.githubClock && !this.isForeign(r.githubDevice))) {
      options.tell?.(this.githubStarts(), this.githubReviewed);
    }
    if (this.polling || this.now() < this.nextPoll) return;
    this.polling = true;
    try {
      const watches = this.routines.filter((routine) => routine.enabled && routine.schedule.type === "github");
      for (const routine of watches) if (this.isForeign(routine.githubDevice)) this.deliverGithub(routine, undefined, "device");
      if (watches.length) this.nextPoll = this.now() + GITHUB_POLL_MS;
      const own = watches.filter((routine) => !this.isForeign(routine.githubDevice));
      if (!watches.length) return void this.electGithub([], options);
      const ready = own.length ? await this.onGithubClock(own, options) : [];
      const groups = new Map<string, Routine[]>();
      for (const routine of ready) {
        if (routine.schedule.type !== "github") continue;
        const group = groups.get(routine.schedule.repo) ?? [];
        group.push({ ...routine });
        groups.set(routine.schedule.repo, group);
      }
      let slow = false;
      for (const [repo, group] of groups) {
        const events = new Set(group.flatMap((r) => r.schedule.type === "github" ? [r.schedule.event] : []));
        // Overlap the last read: GitHub can list an update late.
        const since = Math.min(...group.map((r) => Math.max(r.githubFrom ?? r.createdAt, (this.githubScans.get(r.id) ?? r.githubScan ?? 0) - GITHUB_OVERLAP_MS)));
        const checks = group.filter((r) => r.schedule.type === "github" && r.schedule.event === "checks");
        const checksFrom = Math.min(...checks.map((r) => r.githubFrom ?? r.createdAt));
        const settled = checks.map((r) => new Set(this.githubDeliveries[r.id]?.map(commitOf)));
        let read: PullRead | undefined;
        let problem: GithubProblem | undefined = slow ? "slow" : undefined;
        if (!slow) {
          try {
            read = await this.github.read(repo, events, since, checksFrom, (id) => settled.every((seen) => seen.has(id)));
          } catch (cause) {
            problem = this.githubTrouble(cause);
            slow = problem === "slow";
          }
        }
        for (const watch of group) {
          const routine = this.routines.find((r) => r.id === watch.id && r.updatedAt === watch.updatedAt);
          if (!routine?.enabled) continue;
          this.deliverGithub(routine, read, problem);
          if (read) this.keepScan(routine, read.at);
        }
      }
      if (!slow && groups.size) this.githubSlowed = 0;
      queueMicrotask(() => void this.tick());
    } catch (error) {
      console.error("routine: could not queue GitHub activity", error);
    } finally {
      this.polling = false;
    }
  }

  private githubTrouble(cause: unknown): GithubProblem {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    const wait = githubSlowdown(error, this.now());
    if (wait === undefined) return githubProblem(error);
    // One account reads every repository, so all of them wait.
    this.nextPoll = this.now() + Math.min(GITHUB_SLOW_MAX_MS, Math.max(wait, GITHUB_POLL_MS * 2 ** ++this.githubSlowed));
    return "slow";
  }

  /** Puts new starts on GitHub's clock, so two PCs with different clocks agree on the earliest. */
  private async onGithubClock(watches: Routine[], options: GithubOptions): Promise<Routine[]> {
    let skew: number;
    try {
      skew = await this.github.clockSkew();
    } catch (cause) {
      const problem = this.githubTrouble(cause);
      for (const routine of watches) if (routine.githubError !== "elsewhere") this.deliverGithub(routine, undefined, problem);
      return [];
    }
    const current = watches.filter((routine) => routine.enabled && this.routines.includes(routine));
    const fresh = current.filter((routine) => !routine.githubClock);
    for (const routine of fresh) {
      routine.githubFrom = (routine.githubFrom ?? routine.createdAt) + skew;
      routine.githubClock = true;
    }
    if (fresh.length) {
      this.save();
      options.tell?.(this.githubStarts(), this.githubReviewed);
    }
    return this.electGithub(current, options);
  }

  private electGithub(watches: Routine[], options: GithubOptions): Routine[] {
    if (!options.elsewhere) return watches;
    const taken = options.elsewhere(this.githubStarts());
    const told = this.githubTold;
    const keyOf = (routine: Routine) => `${routine.id}/${routine.githubFrom}`;
    this.githubTold = new Set(watches.map(keyOf));
    return watches.filter((routine, index) => {
      if (!taken[index]) return options.firstPoll?.(routine.botId) || told.has(keyOf(routine));
      // A watch on another PC is not a receipt for the time since our last read.
      this.deliverGithub(routine, undefined, "elsewhere");
      return false;
    });
  }

  private keepScan(routine: Routine, at: number) {
    this.githubScans.set(routine.id, at);
    if (at - (routine.githubScan ?? 0) < GITHUB_SCAN_SAVE_MS) return;
    routine.githubScan = at;
    this.save();
  }

  private dropWaiting(routineId: string, events: string[]) {
    const left = (this.githubWaiting[routineId] ?? []).filter((event) => !events.includes(event.id));
    if (left.length) this.githubWaiting[routineId] = left;
    else delete this.githubWaiting[routineId];
  }

  private deliverGithub(routine: Routine, read?: PullRead, problem?: GithubProblem) {
    if (routine.schedule.type !== "github") return;
    const { event } = routine.schedule;
    const seen = new Set(this.githubDeliveries[routine.id]);
    const found = (read?.events ?? []).filter((d) => d.event === event && d.at > (routine.githubFrom ?? routine.createdAt) && !seen.has(d.id) && !seen.has(commitOf(d.id)));
    const newer = new Set(found.map((d) => commitOf(d.id)));
    const before = this.githubWaiting[routine.id] ?? [];
    const closedBy = (pull: string, at: number) => at <= (read?.closed.get(pull) ?? -Infinity);
    // The bot works with this PC's account: what that opened while a run worked would start the bot without end.
    const byRun = (id: string) => {
      const at = read?.own.get(id);
      return at !== undefined && this.runs.some((run) => run.routineId === routine.id && run.startedAt !== undefined && at >= run.startedAt && at <= (run.finishedAt ?? Infinity));
    };
    const ready = [...before.filter((d) => !newer.has(commitOf(d.id))), ...found.filter((d) => !byRun(d.id))]
      .filter((d) => !closedBy(pullOf(d.id), d.at));
    const syncId = this.options.github?.syncId?.(routine.botId);
    const { repo } = routine.schedule;
    const watch = { botId: routine.botId, repo, event, from: routine.githubFrom ?? routine.createdAt };
    const taken = read && ready.length && syncId ? this.options.github?.elsewhere?.(ready.map(d => ({ ...watch, at: d.at, id: d.id }))) : undefined;
    const fresh = ready.filter((_, index) => !taken?.[index]);
    const pending = ready.filter((_, index) => taken?.[index] === true);
    const claimed = read && fresh.length && syncId ? claimGithubEvents(dirname(this.file), syncId, routine.id, fresh) : fresh;
    const pulls = new Map<string, PullEvent[]>();
    // Only a read tells which pull requests were closed meanwhile.
    if (read) for (const d of claimed) pulls.set(pullOf(d.id), [...(pulls.get(pullOf(d.id)) ?? []), d]);
    const mine = this.runs.filter((run) => run.routineId === routine.id && run.github);
    for (const pull of pulls.keys()) {
      if (mine.some((run) => run.github!.pull === pull && isActive(run))) pulls.delete(pull);
    }
    const late = mine.filter((run) => run.status === "queued" && ((problem === "elsewhere" && !syncId) || closedBy(run.github!.pull ?? "", run.scheduledFor)));
    const changed = routine.githubError !== problem;
    if (!found.length && claimed.length + pending.length === before.length && !pulls.size && !late.length && !changed) return;
    const runs: RoutineRun[] = [];
    this.commitMutation(() => {
      routine.githubError = problem;
      this.githubWaiting[routine.id] = [...claimed, ...pending];
      this.dropWaiting(routine.id, []);
      for (const run of late) Object.assign(run, { status: "cancelled", finishedAt: this.now() });
      for (const [pull, events] of pulls) {
        const last = events.at(-1)!;
        const run = this.newRun(routine, last.at, false);
        run.triggerSource = "webhook";
        run.deliveryId = last.id;
        run.github = { device: routine.githubDevice, pull, watch, events: events.map((d) => d.id) };
        if (events.length > 1) run.github.times = events.map(d => d.at);
        // Nobody here wrote these words: no "@" in them may name a file of this PC.
        run.prompt = githubPrompt(routine.prompt, events.map((d) => ({ ...d, data: inertMentions(d.data) })));
        runs.push(run);
      }
      // Receipts outlive the run history, so nothing starts twice.
      if (found.length) this.githubDeliveries[routine.id] = [...seen, ...found.map((d) => d.id)];
      this.dropRuns(this.runs.filter((run) => run.github && !isActive(run)).slice(0, -GITHUB_RUNS_KEPT));
    });
    // Not in the commit: it writes two files, and a stop between them must leave what starts in one of them.
    for (const run of runs) this.dropWaiting(routine.id, run.github!.events!);
    if (changed) this.emitRoutine(routine);
    for (const run of [...late, ...runs]) this.emitRun(run);
  }

  private queuedReview(run: RoutineRun, routine?: Routine) {
    const github = run.github;
    const elsewhere = this.options.github?.elsewhere;
    if (!github?.events?.length || !elsewhere) return "start";
    // Older queues have the original repository and event in the ID, but only the last event's time.
    const [owner, repo, , kind] = github.events[0]!.split("/");
    const watch: GithubStart = github.watch ?? {
      botId: run.botId, repo: owner + "/" + repo, event: kind === "open" ? "opened" : kind === "checks" ? "checks" : "comment",
      from: routine?.githubFrom ?? routine?.createdAt ?? run.createdAt,
    };
    const events = github.events.map((id, i, all) => ({
      ...watch, id, at: github.times ? github.times[i] ?? undefined : i === all.length - 1 ? run.scheduledFor : undefined,
    }));
    const taken = elsewhere(events);
    if (!taken.some(Boolean)) return "start";
    if (taken.every(Boolean)) return taken.includes(true) ? "pending" : "reviewed";
    // Each event is one JSON line, even when the comment itself contains line breaks.
    const data = run.prompt!.split("\n").slice(-events.length - 1, -1);
    const same = routine?.schedule.type === "github" && routine.botId === watch.botId && routine.githubFrom === watch.from &&
      routine.schedule.repo === watch.repo && routine.schedule.event === watch.event;
    const left: PullEvent[] = [];
    events.forEach(({ id, at, event }, i) => {
      const row = { id, at: at ?? run.scheduledFor, event, data: data[i]! };
      if (!taken[i]) left.push(row);
      else if (taken[i] === true && same) (this.githubWaiting[run.routineId] ??= []).push(row);
    });
    const last = left.at(-1)!;
    github.events = left.map(d => d.id);
    github.times = events.flatMap((d, i) => taken[i] ? [] : [d.at ?? null]);
    run.deliveryId = last.id;
    run.scheduledFor = last.at;
    run.prompt = githubPrompt(githubTask(run.prompt!), left);
    this.save();
    return "start";
  }

  private earlierRun(routine: Routine, now: number, today = now) {
    const { schedule, nextRunAt } = routine;
    if (!routine.enabled || !nextRunAt || nextRunAt <= now || (schedule.type !== "interval" && schedule.type !== "daily")) return;
    const last = this.runs.findLast(run => run.routineId === routine.id && !run.manual);
    if (routine.updatedAt <= today && !(last && last.scheduledFor > today && last.createdAt > today)) return;
    const minute = now - now % 60_000;
    let due;
    if (schedule.type === "daily") due = nextOccurrence(schedule, minute - 1);
    else {
      const step = schedule.minutes * 60_000;
      const slot = nextRunAt - Math.floor((nextRunAt - minute) / step) * step;
      due = nextOccurrence(schedule, slot - step);
    }
    if (due && due < nextRunAt && due !== last?.scheduledFor) return due;
  }

  async tick(): Promise<void> {
    if (this.stopped) return;
    // A sweep awaiting a start still owns the queue, but must not block expiry.
    const dispatch = !this.ticking;
    this.ticking = true;
    try {
      const corrected = dispatch ? this.observeClock?.() : undefined;
      let changed = corrected !== undefined;
      const now = this.now();
      if (corrected !== undefined) for (const routine of this.routines) {
        const due = this.earlierRun(routine, corrected, now);
        if (!due) continue;
        routine.nextRunAt = due;
        this.emitRoutine(routine);
      }
      const overdue = this.runs.filter((run) => expired(run, now));
      if (overdue.length) await Promise.all(overdue.map((run) => this.cancelRun(run.id)));
      if (!dispatch) return;
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (this.zone !== zone) {
        const previousDate = new Intl.DateTimeFormat("en-CA", { timeZone: this.zone });
        const localDate = new Intl.DateTimeFormat("en-CA");
        const today = localDate.format(now);
        this.zone = zone;
        for (const routine of this.routines) {
          if (!routine.enabled || routine.schedule.type !== "daily") continue;
          const last = this.runs.findLast(run => run.routineId === routine.id && !run.manual);
          const rang = last && previousDate.format(last.scheduledFor) === today;
          const due = nextOccurrence(routine.schedule, now - CATCH_UP_MS - 1);
          const pending = due && due <= now && routine.nextRunAt && previousDate.format(routine.nextRunAt) === localDate.format(due);
          const from = rang ? new Date(now).setHours(23, 59, 59, 999) : now - now % 60_000 - 1;
          const next = !rang && pending ? due : nextOccurrence(routine.schedule, from);
          routine.nextRunAt = next && next === last?.scheduledFor ? nextOccurrence(routine.schedule, next) : next;
          this.emitRoutine(routine);
          changed = true;
        }
      }
      const missedRuns: RoutineRun[] = [];
      const missedNotified = new Set<string>();
      const rangWakes = new Set<string>();
      const caughtUp: RoutineRun[] = [];
      const due = this.routines.filter(routine => routine.enabled && routine.nextRunAt != null && routine.nextRunAt <= now);
      if (due.length || changed) this.commitMutation(() => {
        for (const routine of due) {
          let scheduledFor: number | null = routine.nextRunAt!;
          let catchUpAt: number | null = null;
          if (routine.schedule.type === "interval") {
            const { due, next } = latestDue(routine.schedule, scheduledFor, now);
            const going = this.runs.some((run) => run.routineId === routine.id && !(queuedSlot(run) && run.scheduledFor < due) &&
              (isActive(run) || (run.createdAt <= due && (run.finishedAt ?? 0) >= due)));
            if (!going && runsOn(routine.schedule, now)) {
              const waiting = this.runs.find(run => run.routineId === routine.id && queuedSlot(run));
              if (waiting) {
                waiting.scheduledFor = due;
                caughtUp.push(waiting);
              } else catchUpAt = due;
            }
            scheduledFor = next;
          }
          // Older saves could hold the missed card while the schedule still pointed at that slot.
          const recorded = new Set(this.runs.filter((run) => run.routineId === routine.id && run.status === "missed" && run.createdAt <= now).map((run) => run.scheduledFor));
          while (scheduledFor !== null && scheduledFor <= now) {
            // a wake is never missed: one overdue past the catch-up window still fires, late
            if (recorded.has(scheduledFor)) {
              scheduledFor = routine.schedule.type === "once" ? null : nextOccurrence(routine.schedule, scheduledFor);
              continue;
            }
            if (now - scheduledFor > CATCH_UP_MS && !routine.wake) {
              const missed = this.newRun(routine, scheduledFor, false);
              missed.status = "missed";
              missed.finishedAt = now;
              missed.error = "This computer was offline for more than 12 hours after the scheduled time";
              caughtUp.push(missed);
              // every missed slot keeps its card; one routine toasts once per catch-up
              if (!missedNotified.has(routine.id)) {
                missedNotified.add(routine.id);
                missedRuns.push({ ...missed });
              }
            } else {
              catchUpAt = scheduledFor;
            }
            scheduledFor =
              routine.schedule.type === "once" ? null : nextOccurrence(routine.schedule, scheduledFor);
          }
          if (catchUpAt !== null) {
            const run = this.newRun(routine, catchUpAt, false);
            if (routine.wake && now - catchUpAt > WAKE_LATE_MS) {
              run.late = true;
              run.routineName = `${run.routineName} (late)`;
            }
            caughtUp.push(run);
          }
          if (routine.wake) rangWakes.add(routine.id);
          routine.nextRunAt = scheduledFor;
          if (routine.schedule.type === "once") routine.enabled = false;
          // An open card pins updatedAt, and a short interval would outdate it before the person answers.
          if (routine.schedule.type !== "interval") routine.updatedAt = Math.max(now, routine.updatedAt + 1);
        }
        // the fired wake leaves in the same save as its run, so it can never ring twice
        if (rangWakes.size) this.routines = this.routines.filter((routine) => !rangWakes.has(routine.id));
      });
      for (const routine of due) this.emitRoutine(routine);
      for (const id of rangWakes) this.options.emit?.({ kind: "routine.deleted", routineId: id });
      // emitRun can save, so a run goes out only once its wake is gone from the file
      for (const run of caughtUp) this.emitRun(run);
      for (const missed of missedRuns) this.options.onRunFailed?.(missed);

      const queued = this.runs
        .filter((run) => run.status === "queued" && (this.wakeRetries.get(run.id)?.nextAt ?? 0) <= now)
        .sort((a, b) => a.scheduledFor - b.scheduledFor);
      this.dropPassedSlots(queued);
      const lettingIn = new Set<string>();
      for (const run of queued) {
        if (this.stopped) return;
        if (run.status !== "queued" || this.isForeign(run.github?.device)) continue;
        const routine = run.triggerSource === "manual" ? undefined : this.routines.find((r) => r.id === run.routineId);
        if (run.github) {
          const review = this.queuedReview(run, routine);
          if (review === "reviewed") await this.cancelRun(run.id);
          if (review !== "start") continue;
        }
        if (routine && !runsOn(routine.schedule, now)) {
          await this.cancelRun(run.id);
          continue;
        }
        const source = firesInChat(run) ? run.sourceThreadId : undefined;
        const room = Boolean(source && this.options.inRoom?.(source));
        const state = this.options.botState(run.botId, source);
        if (state === "busy" || (lettingIn.has(run.botId) && !run.manual && !room)) continue;
        if (state === "missing") {
          this.failRun(run, "The assigned bot no longer exists");
          continue;
        }
        if (routine?.requestedBy && routine.sourceThreadId && this.options.switchedOff?.(routine.sourceThreadId, routine.requestedBy, run.botId)) continue;
        if (firesInChat(run)) {
          if (!room && this.letsIn(run)) {
            lettingIn.add(run.botId);
            continue;
          }
          await this.startChatRun(run);
          continue;
        }
        // A webhook is an incoming message, so make its task the bot's live
        // chat immediately. Cloud work remains detached and unobtrusive.
        const task = run.threadId && this.options.hasTask?.(run.botId, run.threadId) !== false
          ? { threadId: run.threadId }
          : this.options.createTask(run.botId, run.routineName, run.triggerSource === "webhook" && !run.github, (threadId) => {
            run.threadId = threadId;
            this.save();
          });
        if (!task) {
          this.failRun(run, "Could not create a task for this run");
          continue;
        }
        this.saveRun(run, { threadId: task.threadId, startedAt: this.now(), status: "running" });
        if (run.github) this.options.github?.tell?.(this.githubStarts(), this.githubReviewed);
        this.emitRun(run);
        try {
          const prompt = run.prompt ?? this.routines.find((r) => r.id === run.routineId)?.prompt;
          if (!prompt) {
            this.failThread(task.threadId, "The alarm was deleted before it could start");
            continue;
          }
          const triggerSource = run.triggerSource ?? (run.manual ? "manual" : "schedule");
          await this.options.startTurn(
            run.botId,
            task.threadId,
            prompt,
            run.runOn ?? "maus",
            triggerSource,
            (message) => this.failThread(task.threadId, message),
            run.id,
          );
        } catch (error) {
          if (error instanceof Error && isBusyRejection(error)) this.requeue(run);
          else this.failThread(task.threadId, error instanceof Error ? error.message : String(error));
        }
      }
    } finally {
      if (dispatch) {
        this.ticking = false;
        if (this.sweepAgain) queueMicrotask(() => void this.tick());
        this.sweepAgain = false;
      }
    }
  }

  /** The run stays queued meanwhile, the bot's later ones behind it: other bots start, and a restart rings it again. */
  private letsIn(run: RoutineRun): boolean {
    const done = this.lettingIn.get(run.id);
    if (!this.options.letIn || run.manual || done) {
      this.lettingIn.delete(run.id);
      return false;
    }
    if (done === undefined) {
      this.lettingIn.set(run.id, false);
      void this.options.letIn({ ...run }).finally(() => {
        this.lettingIn.set(run.id, true);
        this.sweepAgain = this.ticking;
        void this.tick();
      });
    }
    return true;
  }

  private async startChatRun(run: RoutineRun) {
    const prompt = run.prompt ?? this.routines.find((r) => r.id === run.routineId)?.prompt;
    if (!prompt) {
      this.failRun(run, "The alarm was deleted before it could start");
      return;
    }
    this.saveRun(run, { startedAt: this.now(), status: "running" });
    this.emitRun(run);
    const triggerSource = run.triggerSource ?? (run.manual ? "manual" : "schedule");
    const fail = (message: string) => {
      if (!["running", "waiting"].includes(run.status)) return;
      if (run.wake && !PERMANENT_WAKE_ERRORS.has(message)) {
        this.requeueWake(run);
        return;
      }
      // it never reached the bot, so its card is no delivery boundary
      this.failRun(run, message, { startedAt: undefined });
      queueMicrotask(() => void this.tick());
    };
    try {
      const line = routinePromptLine(run, prompt, this.now());
      await this.options.startChatTurn({ ...run, triggerSource }, line, fail);
    } catch (error) {
      if (error instanceof Error && isBusyRejection(error)) this.requeue(run);
      else fail(error instanceof Error ? error.message : String(error));
    }
  }

  /** Transient start failures put a wake back on a backoff instead of dropping it. */
  private requeueWake(run: RoutineRun) {
    const failures = (this.wakeRetries.get(run.id)?.failures ?? 0) + 1;
    const delay = WAKE_RETRY_MINUTES[Math.min(failures - 1, WAKE_RETRY_MINUTES.length - 1)]! * 60_000;
    this.requeue(run);
    this.wakeRetries.set(run.id, { failures, nextAt: this.now() + delay });
  }

  /** Lost a start race: the run waits for the next settle instead of failing. */
  private requeue(run: RoutineRun) {
    if (run.status !== "running") return;
    this.saveRun(run, { status: "queued", startedAt: undefined, rowsAfter: undefined });
    this.emitRun(run);
  }

  /** A chat run is matched by its chat and bot: a room thread hosts several members' turns. */
  private liveRunFor(event: RuntimeEvent, ownerBotId: string | undefined): RoutineRun | undefined {
    return this.runs.find(
      (r) =>
        ["running", "waiting"].includes(r.status) &&
        (r.threadId ? r.threadId === event.threadId : r.sourceThreadId === event.threadId && r.botId === ownerBotId) &&
        (!event.turnId || !this.turnIds.has(r) || this.turnIds.get(r) === event.turnId),
    );
  }

  /** Called once a request really waits on the user. Auto mode answers most
   * requests moments after they open, so opening alone must not flip the run. */
  requestWaiting(event: RuntimeEvent, ownerBotId: string | undefined): RoutineRun | null {
    if (event.type !== "request.opened") return null;
    const run = this.liveRunFor(event, ownerBotId);
    if (!run) return null;
    this.saveRun(run, { status: "waiting", attention: redactSecretsInText(event.summary).trim().slice(0, 500) || undefined });
    this.emitRun(run);
    return { ...run };
  }

  handleRuntimeEvent(event: RuntimeEvent, ownerBotId: string | undefined, replyMessageId?: string, hold?: (runId: string) => boolean): RoutineRun | null {
    const run = this.liveRunFor(event, ownerBotId);
    if (!run) return null;
    if (event.type === "turn.started") {
      run.usageLimit = undefined;
      run.safetyRefusal = undefined;
      this.wakeRetries.delete(run.id);
      if (event.turnId) this.turnIds.set(run, event.turnId);
    }
    if ((event.type === "turn.started" || event.type === "turn.retrying" || event.type === "request.resolved") && expired(run, this.now())) {
      void this.cancelRun(run.id);
      return null;
    }
    if (event.type === "request.resolved") {
      this.saveRun(run, { status: "running", attention: undefined });
    } else if (event.type === "item.completed" && event.itemType === "assistant_text" && !event.summarized) {
      this.saveRun(run, { output: redactSecretsInText(event.text).trim().slice(0, 2_000) });
    } else if (event.type === "runtime.error") {
      const patch: Partial<RoutineRun> = { error: redactSecretsInText(event.message).slice(0, 500), safetyRefusal: event.safetyRefusal };
      if (event.usageLimit && !event.usageLimit.model) patch.usageLimit = { resetsAt: event.usageLimit.resetsAt, driverKind: event.provider, ...(event.usageLimit.planModel && { planModel: true }) };
      this.saveRun(run, patch);
    } else if (event.type === "turn.retrying") {
      // the driver will relaunch this same run; a transient blip is not a
      // receipt-worthy failure, so keep the run running and stay quiet
      return null;
    } else if (event.type === "turn.completed") {
      if (!event.ok && expired(run, this.now())) {
        void this.cancelRun(run.id);
        return null;
      }
      if (!event.ok && !run.safetyRefusal && hold?.(run.id)) {
        this.turnIds.delete(run);
        run.status = "running";
        run.attention = undefined;
        run.error = redactSecretsInText(event.stopReason ?? run.error ?? "The bot did not complete this run").slice(0, 500);
        return null;
      }
      const patch: Partial<RoutineRun> = { cost: event.cost, denials: event.denials };
      if (!event.ok) {
        if (event.tooLong) patch.tooLong = true;
        this.failRun(run, run.safetyRefusal ? run.error ?? "" : event.stopReason ?? run.error ?? "The bot did not complete this run", patch);
        if (run.threadId) queueMicrotask(() => void this.tick());
        return { ...run };
      }
      patch.status = "completed";
      if (run.wakeChat && replyMessageId) patch.replyMessageId = replyMessageId;
      patch.attention = undefined;
      patch.finishedAt = this.now();
      if (run.wakeChat && this.options.wakeShown?.({ ...run, ...patch }) === false) patch.seenAt = patch.finishedAt;
      this.saveRun(run, { ...patch, error: undefined, usageLimit: undefined });
      this.turnIds.delete(run);
      this.wakeRetries.delete(run.id);
    } else {
      return null;
    }
    this.emitRun(run);
    // a chat run's settle ticks after held sends claim the bot
    if (event.type === "turn.completed" && run.threadId) queueMicrotask(() => void this.tick());
    return { ...run };
  }

  failThread(threadId: string, message: string) {
    const run = this.runs.find((r) => r.threadId === threadId && ["running", "waiting"].includes(r.status));
    if (!run) return;
    this.failRun(run, message);
    queueMicrotask(() => void this.tick());
  }

  private failRun(run: RoutineRun, message: string, patch: Partial<RoutineRun> = {}) {
    this.saveRun(run, { ...patch, status: "failed", attention: undefined, error: redactSecretsInText(message).slice(0, 500), finishedAt: this.now() });
    this.turnIds.delete(run);
    this.wakeRetries.delete(run.id);
    this.emitRun(run);
    this.options.onRunFailed?.({ ...run });
  }

  private initialOccurrence(schedule: RoutineSchedule, now: number): number | null {
    // Return the original time, not max(at, now): tick() already decides
    // whether a stale "once" run fires or is recorded as "missed" based on
    // how far past the scheduled time it is. Clamping to now here hides the
    // original schedule from the run receipt (scheduledFor would read "now"
    // instead of the time the user chose) and prevents the 12-hour missed
    // threshold from ever triggering for a "once" routine created late.
    if (schedule.type === "once") return schedule.at;
    return nextOccurrence(schedule, now);
  }

  private newRun(routine: Routine, scheduledFor: number, manual: boolean): RoutineRun {
    const run: RoutineRun = {
      id: randomUUID(),
      routineId: routine.id,
      routineName: routine.name,
      prompt: routine.prompt,
      ...(routine.durationMinutes !== undefined ? { durationMinutes: routine.durationMinutes } : {}),
      botId: routine.botId,
      runOn: routine.runOn ?? "maus",
      scheduledFor,
      status: "queued",
      manual,
      triggerSource: manual ? "manual" : "schedule",
      sourceThreadId: routine.sourceThreadId,
      createdAt: this.now(),
    };
    if (routine.wake) run.wake = true;
    if (routine.webhook) run.webhook = true;
    if (routine.guest) run.guest = true;
    if (routine.forGuests) run.forGuests = true;
    if (routine.answersGuest) run.answersGuest = true;
    if (routine.asOwner) run.asOwner = true;
    this.runs.push(run);
    this.trimRuns();
    return run;
  }

  private trimRuns() {
    if (this.runs.length > MAX_RUNS) {
      const oldest = this.runs.find((candidate) => !isActive(candidate) && (candidate.status !== "missed" || candidate.cardMessageId));
      if (oldest) this.dropRuns([oldest]);
    }
  }

  private dropRuns(old: RoutineRun[]) {
    if (!old.length) return;
    this.pastThreads = this.pastThreads.concat(old.flatMap((run) => run.threadId ? [run.threadId] : []));
    this.runs = this.runs.filter((run) => !old.includes(run));
  }

  private emitRoutine(routine: Routine) {
    this.options.emit?.({ kind: "routine", routine: { ...routine, schedule: { ...routine.schedule } } });
  }

  private emitRun(run: RoutineRun) {
    const card = this.notifyRunChanged(run);
    // A run follows its card: a gone or missing source falls back to the bot's 1:1.
    if (card && (run.cardMessageId !== card.messageId || run.sourceThreadId !== card.threadId || card.lastRowId)) {
      this.saveRun(run, { cardMessageId: card.messageId, sourceThreadId: card.threadId, rowsAfter: run.rowsAfter ?? card.lastRowId });
    }
    this.options.emit?.({ kind: "routine.run", run: { ...run } });
  }

  private notifyRunChanged(run: RoutineRun) {
    try {
      return this.options.onRunChanged?.({ ...run }) ?? null;
    } catch (error) {
      // Reporting is secondary to scheduler truth. A transcript write must
      // never strand the run in memory or prevent the next tick.
      console.error("routine: source-thread lifecycle update failed", error);
      return null;
    }
  }

  private matchingRoutineRequestReceipt(request: RoutineRequestCommit): RoutineRequestReceipt | null {
    const receipt = this.routineRequestReceipts.find((candidate) => candidate.requestId === request.requestId);
    if (!receipt) return null;
    if (
      receipt.action !== request.action ||
      receipt.messageId !== request.messageId ||
      receipt.botId !== request.botId ||
      receipt.threadId !== request.threadId ||
      receipt.fingerprintVersion !== request.fingerprintVersion ||
      receipt.fingerprint !== request.fingerprint
    ) {
      throw new Error("Routine request receipt does not match this confirmation card");
    }
    return receipt;
  }

  private rememberRoutineRequest(
    request: RoutineRequestCommit,
    resultId: string,
    appliedAt: number,
  ) {
    const existing = this.matchingRoutineRequestReceipt(request);
    if (existing) {
      if (existing.resultId !== resultId) throw new Error("Routine request receipt has another result");
      return;
    }
    this.routineRequestReceipts.unshift({ ...request, resultId, appliedAt });
  }

  /**
   * A confirmation receipt is only true once the scheduler mutation and its
   * receipt reached the same atomic file. Restore the complete in-memory
   * state if writing or renaming that file fails so a retry cannot mistake an
   * uncommitted action for a durable one.
   */
  private commitMutation(mutate: () => void): void {
    const before = {
      githubDeliveries: { ...this.githubDeliveries },
      githubWaiting: { ...this.githubWaiting },
      githubReviewed: { ...this.githubReviewed },
      pastThreads: this.pastThreads,
      routines: this.routines.map((routine) => ({ ...routine, schedule: { ...routine.schedule } })),
      runs: this.runs.map((run) => ({ run, saved: { ...run, denials: run.denials ? [...run.denials] : undefined } })),
      receipts: this.routineRequestReceipts.map((receipt) => ({ ...receipt })),
    };
    try {
      mutate();
      this.save();
    } catch (error) {
      this.routines = before.routines;
      this.githubDeliveries = before.githubDeliveries;
      this.githubWaiting = before.githubWaiting;
      this.githubReviewed = before.githubReviewed;
      this.pastThreads = before.pastThreads;
      // Active turns are keyed by the original run, including while a start awaits its result.
      this.runs = before.runs.map(({ run, saved }) => {
        for (const key of Object.keys(run)) if (!Object.hasOwn(saved, key)) Reflect.deleteProperty(run, key);
        return Object.assign(run, saved);
      });
      this.routineRequestReceipts = before.receipts;
      try {
        this.saveGithub();
      } catch {}
      throw error;
    }
  }

  private write(file: string, text: string) {
    mkdirSync(dirname(file), { recursive: true });
    if (this.unloaded.delete(file)) setAsideFile(file);
    writeFileAtomic(file, text);
  }

  private githubJson() {
    return JSON.stringify({
      version: 1,
      routines: this.routines.filter((routine) => routine.schedule.type === "github"),
      deliveries: this.githubDeliveries,
      ...(Object.keys(this.githubReviewed).length && { reviewed: this.githubReviewed }),
      waiting: this.githubWaiting,
    } satisfies GithubFile, null, 2);
  }

  private saveGithub() {
    const text = this.githubJson();
    if (text === this.githubSaved) return;
    this.write(this.githubFile, text);
    this.githubSaved = text;
  }

  private saveRun(run: RoutineRun, patch: Partial<RoutineRun>) {
    if ((run.github && patch.threadId && patch.status === "running") || patch.cardMessageId) {
      this.commitMutation(() => {
        Object.assign(run, patch);
        if (patch.cardMessageId) this.trimRuns();
        else if (run.github) {
          const syncId = this.options.github?.syncId?.(run.botId);
          if (syncId) for (const key of (run.github.events ?? []).flatMap(id => reviewedKeys(syncId, id))) this.githubReviewed[key] = 0;
        }
      });
      return;
    }
    this.save(this.runs.map(row => row === run ? { ...row, ...patch } : row));
    Object.assign(run, patch);
  }

  private save(runs = this.runs) {
    this.saveGithub();
    this.write(this.file, JSON.stringify({
      version: 1,
      clock: this.uptime && { at: this.now(), uptime: this.uptime(), zone: this.zone, bootId: this.options.bootId },
      ...(this.pastThreads.length && { pastThreads: this.pastThreads }),
      routines: this.routines.filter((routine) => routine.schedule.type !== "github"),
      runs,
      routineRequestReceipts: this.routineRequestReceipts,
      ...(this.wakeCardsFlagged ? { wakeCardsFlagged: true as const } : {}),
    } satisfies RoutineFile, null, 2));
    this.unsavedChatStop = false;
  }
}
