import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import { wasTyped } from "../shared/live-call.ts";
import { steadyNow } from "../shared/steady-time.ts";
import { isCompletedTaskRecord } from "../shared/task-resume.ts";
import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { applicable } from "./limit-wait.ts";
import type { RateLimitsReport } from "./rate-limits-store.ts";
import type { StartedTurn } from "./send-receipt.ts";
import type { Message } from "./store.ts";
import { isRecoveryFlushReason } from "./task-recovery-flush.ts";
import type { TaskResumePacket } from "./task-state.ts";

export const KEEP_GOING_INTERVAL_MS = 30 * 60_000;
export const KEEP_GOING_USAGE_FRESH_MS = 2 * 60 * 60_000;
const RECEIPTS_KEPT = 40;
export const KEEP_GOING_RULES =
  `Agentic Mode is on. Don't end a turn while this task has a pending step you can do and nothing is running: start it. No question cards or "want me to" offers: decide on merit and report what you did. Ask only for logins, deletes, money, or push/merge/release rules.`;

export type KeepGoingSkip =
  | "off"
  | "not-owner"
  | "paused"
  | "wakes-paused"
  | "task-changed"
  | "busy"
  | "queued"
  | "waiting"
  | "no-task-record"
  | "blockers"
  | "no-approved-step"
  | "usage-unknown"
  | "usage-stale"
  | "usage-low"
  | "panes-unknown"
  | "workers-running"
  | "dispatch-failed";

export type KeepGoingResult = { dispatched: string } | { skipped: KeepGoingSkip };
type PauseReason = "no-progress" | "bot-paused" | "other-pc" | "task-changed" | "usage-unknown" | "usage-stale" | "usage-low" | "waiting";
export type KeepGoingView = { paused: PauseReason | null } | null;

const statusSchema = z.enum(["pending", "active", "done", "skipped"]);
const startAfterSchema = z.iso.datetime({ offset: true }).regex(/T\d{2}:\d{2}:\d{2}/);
const receiptSchema = z.object({
  at: z.number(),
  step: z.string(),
  outcome: z.enum(["pending", "progress", "no-progress", "failed"]),
  before: z.union([
    z.array(z.object({ step: z.string(), status: statusSchema })),
    z.record(z.string(), statusSchema),
  ]),
});
const entrySchema = z.object({
  on: z.boolean(),
  ownerDeviceId: z.string(),
  threadId: z.string(),
  revision: z.number().int().nonnegative(),
  steps: z.array(z.string()),
  approvedAt: z.number(),
  startAfter: startAfterSchema.optional(),
  /** What the person was last told this task needs from them. */
  waiting: z.string().optional(),
  paused: z.enum(["no-progress", "bot-paused", "usage-unknown", "usage-stale"]).optional(),
  /** Off by the bot itself. Any other Off is the person's, also one from a version that did not say. */
  byBot: z.boolean().optional(),
  receipts: z.array(receiptSchema),
});
const fileSchema = z.object({ v: z.literal(1), bots: z.record(z.string(), entrySchema) });

type Entry = z.infer<typeof entrySchema>;
type Receipt = z.infer<typeof receiptSchema>;

function usagePause(reason: Entry["paused"]): boolean {
  return reason === "usage-unknown" || reason === "usage-stale";
}

export interface KeepGoingTurnOptions {
  threadId: string;
  cardContinuation: true;
  unattended: true;
  keepGoingWake: true;
}

export interface KeepGoingDeps {
  deviceId(): string;
  /** null when the bot is gone */
  botThreadId(botId: string): string | null;
  busy(botId: string, threadId: string): boolean;
  queuedSends(botId: string): boolean;
  stopped?(botId: string): boolean;
  wakesPaused(botId: string): boolean;
  recent?(threadId: string): Iterable<Message>;
  packet(threadId: string): TaskResumePacket | null;
  cachedUsage?(botId: string): RateLimitsReport | null;
  usage(botId: string): Promise<RateLimitsReport | null>;
  model?(botId: string): string | undefined;
  /** Live worker panes; null when the terminal bridge could not say. */
  livePanes(botId: string): Promise<number | { working: number; scripts?: string } | null>;
  /** A detached start returns its claim and reports delivery through onWake. */
  dispatch(botId: string, prompt: string, options: KeepGoingTurnOptions, onWake: (outcome: "pending" | "failed") => void): Promise<StartedTurn | void>;
  paused(botId: string, threadId: string, reason?: "off"): void;
  /** The task stands still until the person helps. Called once for each new need. */
  waiting(botId: string, threadId: string, need: string): void;
  changed(botId: string): void;
  log?(line: string): void;
  file?: string;
  now?(): number;
}

function normalizeStep(step: string): string {
  return step.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Same unattended mark a scheduled routine turn gets, without its detached-task record handling. */
export function keepGoingTurnOptions(threadId: string): KeepGoingTurnOptions {
  return { threadId, cardContinuation: true, unattended: true, keepGoingWake: true };
}

export const KEEP_GOING_TOOLS = "; mark it active and launch a worker if needed. If none can be done without the user, call set_keep_going(on: false) and say why in one line.";

export function keepGoingPrompt(step: string, again = false): string {
  if (again) return `[Agentic Mode] Go on with the active step "${step}" from what is already there, without repeating finished work${KEEP_GOING_TOOLS}`;
  return `[Agentic Mode] Start the first pending step in this approved task you can do without the user (first pending: "${step}")${KEEP_GOING_TOOLS}`;
}

function usageSkip(report: RateLimitsReport | null, now: number, model = "") {
  if (!report || report.windows.length === 0) return "usage-unknown";
  const observed = Date.parse(report.observedAt);
  if (!Number.isFinite(observed) || now - observed > KEEP_GOING_USAGE_FRESH_MS) return "usage-stale";
  return report.windows.every((window) => window.usedPercent < 100 || (window.resetsAt !== null && window.resetsAt <= now) || !applicable(window.id, model)) ? null : "usage-low";
}

function moved(packet: TaskResumePacket | null, { at, before }: Receipt): boolean {
  if (!packet) return false;
  if (packet.completed.some((item) => item.at >= at)) return true;
  if (Array.isArray(before)) {
    const steps = (plan: TaskResumePacket["plan"]) => plan.map(({ step, status }) => `${status}:${step}`).sort();
    const previous = steps(before);
    return packet.plan.length !== previous.length || steps(packet.plan).some((step, i) => step !== previous[i]);
  }
  const current = Object.fromEntries(packet.plan.map((item) => [normalizeStep(item.step), item.status]));
  return Object.keys(current).length !== Object.keys(before).length || Object.entries(current).some(([step, status]) => before[step] !== status);
}

/** What the bot wrote down as needed from the person. A failed turn gets another try, and a request ends with its turn. */
function needFromPerson(packet: TaskResumePacket): string {
  if (!packet.plan.some((item) => item.status === "pending" || item.status === "active")) return "";
  return packet.blockers.filter((item) => !item.request && (item.kind === "input" || item.kind === "login")).map((item) => item.note).join("; ");
}

const isBusyRejection = (error: unknown) => (error as { code?: unknown } | null)?.code === "BOT_BUSY";

/** Per-bot switch: every 30 minutes, with no model call, starts a pending task step when nothing runs. */
export class KeepGoing {
  private readonly deps: KeepGoingDeps;
  private readonly file: string;
  private readonly now: () => number;
  private bots: Record<string, Entry> = {};
  private readonly unsavedOff = new Set<string>();
  // null waits for the enabling turn to finish. A missing entry starts the normal interval after restart.
  private readonly lastCheck = new Map<string, number | null>();
  private readonly checking = new Set<string>();
  private readonly checkedUsage = new WeakMap<Entry, RateLimitsReport | null>();
  private readonly shownPause = new WeakMap<Entry, PauseReason | null>();
  private readonly scriptPanes = new Map<string, string | undefined>();
  /** Bot id to the thread of its current turn, only when the user typed it. */
  private readonly userTurns = new Map<string, string>();

  constructor(deps: KeepGoingDeps) {
    this.deps = deps;
    this.file = deps.file ?? join(DATA_DIR, "keep-going.json");
    this.now = deps.now ?? steadyNow;
    try {
      const parsed = fileSchema.safeParse(JSON.parse(readFileSync(this.file, "utf8")));
      if (parsed.success) this.bots = parsed.data.bots;
      for (const entry of Object.values(this.bots)) if (!entry.on && !entry.byBot) entry.paused = "bot-paused";
    } catch {
      // missing or unreadable: every switch stays off
    }
  }

  /** Approval stays with this thread's task as its plan changes. */
  enable(botId: string, threadId: string, packet: TaskResumePacket | null, midTurn = this.deps.busy(botId, threadId), startAfter?: string): void {
    const previous = this.bots[botId];
    const now = this.now();
    this.saveOn(botId, {
      on: true,
      ownerDeviceId: this.deps.deviceId(),
      threadId,
      revision: (previous?.revision ?? 0) + 1,
      steps: [...new Set((packet?.plan ?? []).filter((item) => item.status === "pending").map((item) => normalizeStep(item.step)))],
      approvedAt: now,
      startAfter,
      waiting: previous?.threadId === threadId ? previous.waiting : undefined,
      receipts: previous?.receipts ?? [],
    });
    const first = !previous?.on || this.lastCheck.get(botId) === null;
    this.lastCheck.set(botId, first && midTurn ? null : now);
  }

  /** Stops future dispatch only; running work and panes are left alone. */
  disable(botId: string, byUser = true): void {
    if (byUser) this.userTurns.delete(botId);
    const entry = this.bots[botId];
    if (!entry) return;
    const wasOn = entry.on;
    entry.on = false;
    entry.revision++;
    entry.byBot = !byUser && entry.paused !== "bot-paused";
    if (byUser) entry.paused = "bot-paused";
    else if (entry.paused !== "bot-paused") delete entry.paused;
    delete entry.startAfter;
    delete entry.waiting;
    this.lastCheck.delete(botId);
    this.scriptPanes.delete(botId);
    if (!this.save()) {
      if (wasOn) this.unsavedOff.add(botId);
      throw Object.assign(new Error("Agentic Mode is off, but Wink could not save that. Try again before you restart."), { status: 409 });
    }
  }

  /** A later approval cannot authorize a wake already waiting to start. One that goes on after a limit has found an account with room. */
  wakeGuard(botId: string, threadId: string, afterLimit = false) {
    const revision = this.bots[botId]?.revision;
    return () => {
      if (this.bots[botId]?.revision !== revision || !this.rules(botId, threadId, afterLimit)) {
        throw Object.assign(new Error("Agentic Mode wake cancelled"), { code: "BOT_BUSY" });
      }
    };
  }

  /** Turn instructions while the switch is on and unpaused. */
  rules(botId: string, threadId: string, afterLimit = false): string {
    const entry = this.bots[botId];
    if (!entry?.on || entry.threadId !== threadId) return "";
    return this.pauseReason(botId, entry, afterLimit) === null ? ` ${KEEP_GOING_RULES}` : "";
  }

  turnStarted(botId: string, threadId: string, byUser: boolean): void {
    const entry = this.bots[botId];
    if (byUser && entry?.on && entry.threadId === threadId) {
      this.scriptPanes.set(botId, this.scriptPanes.get(botId) ? "" : undefined);
      // the person answered what this try asked, so it did not fail
      const last = entry.receipts.at(-1);
      if (last?.outcome === "pending") {
        last.outcome = "progress";
        this.save();
      }
    }
    if (byUser) this.userTurns.set(botId, threadId);
    else this.userTurns.delete(botId);
  }

  /** Auto can start this task or retry a stall. Only the person can override a Stop. */
  fromTool(botId: string, threadId: string, on: boolean, packet: TaskResumePacket | null, startAfter?: unknown, auto: boolean | null = false): { ok: true } | { error: string } {
    const previous = this.bots[botId];
    const canWake = auto && (!previous || (previous.paused !== "bot-paused" && previous.ownerDeviceId === this.deps.deviceId()));
    const typed = this.userTurns.get(botId) === threadId;
    const canStart = auto !== null && (typed || canWake);
    if (!on) {
      const notify = previous?.on && !typed;
      this.disable(botId, typed && auto !== null);
      if (notify) this.deps.paused(botId, previous.threadId, "off");
    } else if (this.deps.botThreadId(botId) !== threadId) return { error: "Agentic Mode runs only in this bot's own chat, not in a group or another task. Tell the user to turn it on there." };
    else if (startAfter !== undefined) {
      const parsed = startAfterSchema.safeParse(startAfter);
      if (!parsed.success) return { error: "start_after must be RFC3339 with an offset" };
      const entry = this.bots[botId];
      if (!entry?.on) return { error: "start_after requires Agentic Mode to be on" };
      if (entry.ownerDeviceId !== this.deps.deviceId()) return { error: "Agentic Mode belongs to another PC" };
      if (entry.threadId !== threadId || this.deps.botThreadId(botId) !== threadId) return { error: "Agentic Mode task changed" };
      if (entry.paused === "no-progress" || entry.paused === "bot-paused") {
        if (!canStart) {
          return { error: `Agentic Mode stays paused (${entry.paused === "no-progress" ? "two tries made no progress" : "the user asked to stop"}) until a turn the user typed turns it on` };
        }
        this.enable(botId, threadId, packet, undefined, parsed.data);
      } else this.saveOn(botId, { ...entry, startAfter: parsed.data, revision: entry.revision + 1 });
    } else if (!canStart) return { error: "only a turn the user started with their own message can turn Agentic Mode on" };
    else this.enable(botId, threadId, packet, true);
    return { ok: true };
  }

  pause(botId: string, reason: NonNullable<Entry["paused"]>): void {
    const entry = this.bots[botId];
    if (!entry?.on) return;
    if (entry.paused && (reason !== "bot-paused" || entry.paused === reason)) return;
    entry.paused = reason;
    this.save();
    this.publishPause(botId, entry);
  }

  private pauseReason(botId: string, entry: Entry, afterLimit = false): PauseReason | null {
    if (this.deps.stopped?.(botId)) return "bot-paused";
    if (entry.paused && !usagePause(entry.paused)) return entry.paused;
    if (entry.ownerDeviceId !== this.deps.deviceId()) return "other-pc";
    if (this.deps.botThreadId(botId) !== entry.threadId) return "task-changed";
    const report = this.deps.cachedUsage ? this.deps.cachedUsage(botId) : this.checkedUsage.get(entry);
    const now = this.now();
    const read = report ? usageSkip(report, now, this.deps.model?.(botId)) : "usage-unknown";
    // an old reading says nothing: the next check reads again, and pauses only if it can't
    const usage = read === null || read === "usage-low" ? read : entry.paused;
    return (afterLimit ? null : usage) ?? (entry.startAfter && now < Date.parse(entry.startAfter) ? "waiting" : null);
  }

  view(botId: string): KeepGoingView {
    if (this.unsavedOff.has(botId)) return { paused: "bot-paused" };
    const entry = this.bots[botId];
    return entry?.on ? { paused: this.pauseReason(botId, entry) } : null;
  }

  private publishPause(botId: string, entry: Entry) {
    const paused = this.pauseReason(botId, entry);
    if (this.shownPause.get(entry) === paused) return;
    this.shownPause.set(entry, paused);
    this.deps.changed(botId);
  }

  receipts(botId: string): Receipt[] {
    return structuredClone(this.bots[botId]?.receipts ?? []);
  }

  /** Called on the routines tick; each bot is checked once per interval, never in a burst after a restart. */
  tick(): void {
    const now = this.now();
    for (const [botId, entry] of Object.entries(this.bots)) {
      if (!entry.on) continue;
      this.publishPause(botId, entry);
      const last = this.lastCheck.get(botId);
      if (last === undefined) {
        this.lastCheck.set(botId, now);
        continue;
      }
      if (this.checking.has(botId)) continue;
      if (last === null ? this.deps.busy(botId, entry.threadId) || this.deps.queuedSends(botId) : now - last < KEEP_GOING_INTERVAL_MS) continue;
      this.lastCheck.set(botId, now);
      void this.check(botId).catch((error) => {
        this.log(`Agentic Mode: ${botId} check failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }

  async check(botId: string): Promise<KeepGoingResult> {
    this.checking.add(botId);
    try {
      return await this.evaluate(botId);
    } finally {
      this.checking.delete(botId);
    }
  }

  private async evaluate(botId: string): Promise<KeepGoingResult> {
    const first = this.gate(botId);
    if ("skipped" in first) {
      if (first.skipped === "no-approved-step") this.settle(botId, 0);
      return this.skip(botId, first.skipped);
    }
    const revision = this.bots[botId]!.revision;
    const report = await this.deps.usage(botId);
    // off or re-approved while usage refreshed
    if (this.bots[botId]?.on !== true || this.bots[botId]!.revision !== revision) return this.skip(botId, "off");
    const ready = this.gate(botId);
    if ("skipped" in ready) return this.skip(botId, ready.skipped);
    const current = this.bots[botId]!;
    if (!this.deps.cachedUsage) this.checkedUsage.set(current, report);
    const usage = usageSkip(report, this.now(), this.deps.model?.(botId));
    if (usage) {
      if (usage === "usage-unknown" || usage === "usage-stale") this.pause(botId, usage);
      else this.publishPause(botId, current);
      return this.skip(botId, usage);
    }
    if (usagePause(current.paused)) {
      delete current.paused;
      this.save();
      this.publishPause(botId, current);
    }
    const panes = await this.deps.livePanes(botId).catch(() => null);
    // the switch may have gone off, or been re-approved, while the bridge answered
    if (this.bots[botId]?.on !== true || this.bots[botId]!.revision !== revision) return this.skip(botId, "off");
    if (panes === null) return this.skip(botId, "panes-unknown");
    const { working, scripts } = typeof panes === "number" ? { working: panes } : panes;
    const skip = this.settle(botId, working, scripts);
    if (skip) return this.skip(botId, skip);
    if (working > 0) return this.skip(botId, "workers-running");
    const gate = this.gate(botId);
    if ("skipped" in gate) return this.skip(botId, gate.skipped);
    const entry = this.bots[botId]!;
    const at = this.now();
    const record = (outcome: "pending" | "failed") => {
      const latest = this.bots[botId]!;
      latest.receipts = [...latest.receipts, { at, step: gate.step, outcome, before: gate.before }].slice(-RECEIPTS_KEPT);
      this.save();
      if (outcome === "pending") this.log(`Agentic Mode: ${botId} started a pending step`);
    };
    try {
      const claim = await this.deps.dispatch(botId, keepGoingPrompt(gate.step, gate.again), keepGoingTurnOptions(entry.threadId), record);
      if (claim?.cancelled) return this.skip(botId, "busy");
      if (claim?.dispatchFailed) throw new Error(claim.error);
      if (!claim) record("pending");
    } catch (error) {
      if (isBusyRejection(error)) return this.skip(botId, "busy");
      record("failed");
      this.log(`Agentic Mode: ${botId} dispatch failed: ${error instanceof Error ? error.message : String(error)}`);
      return { skipped: "dispatch-failed" };
    }
    return { dispatched: gate.step };
  }

  private gate(botId: string): { skipped: KeepGoingSkip } | { step: string; again: boolean; before: Receipt["before"] } {
    const entry = this.bots[botId];
    if (!entry?.on) return { skipped: "off" };
    if (entry.ownerDeviceId !== this.deps.deviceId()) return { skipped: "not-owner" };
    // a usage pause clears itself once usage reads fresh again
    if (entry.paused && !usagePause(entry.paused)) return { skipped: "paused" };
    if (this.deps.wakesPaused(botId)) return { skipped: "wakes-paused" };
    const threadId = this.deps.botThreadId(botId);
    if (threadId !== entry.threadId) return { skipped: "task-changed" };
    if (this.deps.busy(botId, threadId)) return { skipped: "busy" };
    if (this.deps.queuedSends(botId)) return { skipped: "queued" };
    for (const row of this.deps.recent?.(threadId) ?? []) {
      if (row.tool?.safetyRefusal && row.turnStart !== "note" && row.turnStart !== "alarm") return { skipped: "blockers" };
      if (wasTyped(row) || row.turnStart === "typed") break;
    }
    const now = this.now();
    if (entry.startAfter && now >= Date.parse(entry.startAfter)) {
      delete entry.startAfter;
      this.save();
    }
    if (entry.startAfter) return { skipped: "waiting" };
    const packet = this.deps.packet(threadId);
    if (!packet) return { skipped: "no-task-record" };
    if (this.needsPerson(botId, entry, needFromPerson(packet))) return { skipped: "blockers" };
    const pending = packet.plan.find((item) => item.status === "pending");
    const active = packet.plan.find((item) => item.status === "active" && (item.step !== packet.instructionStep || !isCompletedTaskRecord(packet)));
    const resume = isRecoveryFlushReason(packet.flushReason) || packet.blockers.some(({ kind }) => kind === "engine");
    const next = resume ? active ?? pending : pending ?? active;
    if (!next) return { skipped: "no-approved-step" };
    return { step: next.step, again: next.status === "active", before: structuredClone(packet.plan) };
  }

  /** Says a new need once, or the task would stand still and look switched on. */
  private needsPerson(botId: string, entry: Entry, need: string): boolean {
    if (need === (entry.waiting ?? "")) return need !== "";
    if (need) entry.waiting = need;
    else delete entry.waiting;
    const last = entry.receipts.at(-1);
    // a try that found what it needs is not a failed one
    if (need && last?.outcome === "pending") last.outcome = "progress";
    this.save();
    if (need) this.deps.waiting(botId, entry.threadId, need);
    return need !== "";
  }

  /** A script may be the job the step awaits. Two tries with the same windows then wait quietly. */
  private settle(botId: string, working: number, scripts?: string): KeepGoingSkip | undefined {
    const entry = this.bots[botId]!;
    if (entry.paused) return "paused";
    const last = entry.receipts.at(-1);
    if (last && this.deps.busy(botId, entry.threadId)) return;
    const tries = () => entry.receipts.filter((receipt) => receipt.at >= entry.approvedAt).slice(-2);
    const idle = (outcomes: Receipt[]) => outcomes.length === 2 && outcomes.every((receipt) => receipt.outcome === "no-progress");
    // a restart forgets the windows: two idle tries without a pause waited for a script
    const changed = this.scriptPanes.has(botId) ? this.scriptPanes.get(botId) !== scripts : !scripts && idle(tries());
    this.scriptPanes.set(botId, scripts);
    if (last && last.outcome !== "progress" && last.outcome !== "failed") {
      const pending = last.outcome === "pending";
      const progress = changed || (pending && working > 0) || ((pending || scripts) && moved(this.deps.packet(entry.threadId), last));
      if (pending || progress) {
        last.outcome = progress ? "progress" : "no-progress";
        this.save();
      }
    }
    const recent = tries();
    if (recent.length < 2 || !recent.every((receipt) => receipt.outcome === "no-progress" || receipt.outcome === "failed")) return;
    if (scripts && idle(recent)) return "workers-running";
    entry.paused = "no-progress";
    this.save();
    this.log(`Agentic Mode: ${botId} paused after two dispatches without progress`);
    this.deps.paused(botId, entry.threadId);
    this.deps.changed(botId);
    return "paused";
  }

  private skip(botId: string, reason: KeepGoingSkip): KeepGoingResult {
    this.log(`Agentic Mode: ${botId} skipped (${reason})`);
    return { skipped: reason };
  }

  private log(line: string): void {
    (this.deps.log ?? console.info)(line);
  }

  private saveOn(botId: string, entry: Entry) {
    if (!this.save({ ...this.bots, [botId]: entry })) {
      throw Object.assign(new Error("Wink could not save Agentic Mode. Try again."), { status: 409 });
    }
    this.bots[botId] = entry;
  }

  private save(bots = this.bots): boolean {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileAtomic(this.file, `${JSON.stringify({ v: 1, bots }, null, 2)}\n`, { mode: 0o600 });
      this.unsavedOff.clear();
      return true;
    } catch (error) {
      console.error("Agentic Mode: save failed", error);
      return false;
    }
  }
}
