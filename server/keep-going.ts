import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import type { RateLimitsReport } from "./rate-limits-store.ts";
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
export type KeepGoingView = { paused: "no-progress" | "bot-paused" | "other-pc" | "task-changed" | "usage-unknown" | "usage-stale" | null } | null;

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
  /** What the person was told this task needs from them. */
  waiting: z.string().optional(),
  paused: z.enum(["no-progress", "bot-paused", "usage-unknown", "usage-stale"]).optional(),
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
  wakesPaused(botId: string): boolean;
  packet(threadId: string): TaskResumePacket | null;
  usage(botId: string): Promise<RateLimitsReport | null>;
  /** Live worker panes; null when the terminal bridge could not say. */
  livePanes(botId: string): Promise<number | null>;
  dispatch(botId: string, prompt: string, options: KeepGoingTurnOptions): Promise<void>;
  /** The failure rule paused this bot. */
  paused(botId: string, threadId: string): void;
  /** The task stands still until the person does this. Called once for each new need. */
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

export function keepGoingPrompt(step: string, again = false): string {
  if (again) return `[Agentic Mode] The last turn ended before it was done. Go on with the active step "${step}" from what is already there, without repeating finished work; launch a worker if needed. If it can't be done without the user, call set_keep_going(on: false) and say why in one line.`;
  return `[Agentic Mode] Start the first pending step in this approved task you can do without the user (first pending: "${step}"); mark it active and launch a worker if needed. If none can be done without the user, call set_keep_going(on: false) and say why in one line.`;
}

function usageSkip(report: RateLimitsReport | null, now: number): KeepGoingSkip | null {
  if (!report || report.windows.length === 0) return "usage-unknown";
  const observed = Date.parse(report.observedAt);
  if (!Number.isFinite(observed) || now - observed > KEEP_GOING_USAGE_FRESH_MS) return "usage-stale";
  return report.windows.every((window) => window.usedPercent < 100) ? null : "usage-low";
}

function moved(packet: TaskResumePacket | null, before: Receipt["before"]): boolean {
  if (!packet) return false;
  if (Array.isArray(before)) {
    return packet.plan.length !== before.length || packet.plan.some((item, i) => item.step !== before[i]!.step || item.status !== before[i]!.status);
  }
  const current = Object.fromEntries(packet.plan.map((item) => [normalizeStep(item.step), item.status]));
  return Object.keys(current).length !== Object.keys(before).length || Object.entries(current).some(([step, status]) => before[step] !== status);
}

/** What the bot wrote down as needed from the person. A failed turn gets another try, and a request ends with its turn. */
function needFromPerson(packet: TaskResumePacket): string {
  return packet.blockers.filter(({ kind, request }) => !request && (kind === "input" || kind === "login")).map(({ note }) => note).join("; ");
}

const isBusyRejection = (error: unknown) => (error as { code?: unknown } | null)?.code === "BOT_BUSY";

/** Per-bot switch: every 30 minutes, with no model call, starts a pending task step when nothing runs. */
export class KeepGoing {
  private readonly deps: KeepGoingDeps;
  private readonly file: string;
  private readonly now: () => number;
  private bots: Record<string, Entry> = {};
  private readonly lastCheck = new Map<string, number>();
  private readonly checking = new Set<string>();
  /** Bot id to the thread of its current turn, only when the user typed it. */
  private readonly userTurns = new Map<string, string>();

  constructor(deps: KeepGoingDeps) {
    this.deps = deps;
    this.file = deps.file ?? join(DATA_DIR, "keep-going.json");
    this.now = deps.now ?? Date.now;
    try {
      const parsed = fileSchema.safeParse(JSON.parse(readFileSync(this.file, "utf8")));
      if (parsed.success) this.bots = parsed.data.bots;
    } catch {
      // missing or unreadable: every switch stays off
    }
  }

  /** Approval stays with this thread's task as its plan changes. */
  enable(botId: string, threadId: string, packet: TaskResumePacket | null): void {
    const previous = this.bots[botId];
    const now = this.now();
    this.bots[botId] = {
      on: true,
      ownerDeviceId: this.deps.deviceId(),
      threadId,
      revision: (previous?.revision ?? 0) + 1,
      steps: [...new Set((packet?.plan ?? []).filter((item) => item.status === "pending").map((item) => normalizeStep(item.step)))],
      approvedAt: now,
      receipts: previous?.receipts ?? [],
    };
    this.lastCheck.set(botId, now);
    this.save();
  }

  /** Stops future dispatch only; running work and panes are left alone. */
  disable(botId: string, byUser = true): void {
    if (byUser) this.userTurns.delete(botId);
    const entry = this.bots[botId];
    if (!entry) return;
    entry.on = false;
    entry.revision++;
    if (byUser) entry.paused = "bot-paused";
    else if (entry.paused !== "bot-paused") delete entry.paused;
    delete entry.startAfter;
    this.lastCheck.delete(botId);
    if (!this.save()) {
      throw Object.assign(new Error("Agentic Mode is off, but Wink could not save that. Try again before you restart."), { status: 409 });
    }
  }

  /** A later approval cannot authorize a wake already waiting to start. */
  wakeGuard(botId: string, threadId: string) {
    const revision = this.bots[botId]?.revision;
    return () => {
      if (this.bots[botId]?.revision !== revision || !this.rules(botId, threadId)) {
        throw Object.assign(new Error("Agentic Mode wake cancelled"), { code: "BOT_BUSY" });
      }
    };
  }

  /** Turn instructions while the switch is on and unpaused. */
  rules(botId: string, threadId: string): string {
    const entry = this.bots[botId];
    if (!entry?.on || entry.threadId !== threadId) return "";
    const startAfter = entry.startAfter;
    if (startAfter && this.now() < Date.parse(startAfter)) return "";
    return this.view(botId)?.paused === null ? ` ${KEEP_GOING_RULES}` : "";
  }

  turnStarted(botId: string, threadId: string, byUser: boolean): void {
    if (byUser) this.userTurns.set(botId, threadId);
    else this.userTurns.delete(botId);
  }

  /** Auto can start this task or retry a stall. Only the person can override a Stop. */
  fromTool(botId: string, threadId: string, on: boolean, packet: TaskResumePacket | null, startAfter?: unknown, auto = false): { ok: true } | { error: string } {
    const canStart = this.userTurns.get(botId) === threadId || (auto && this.bots[botId]?.paused !== "bot-paused");
    if (!on) this.disable(botId, false);
    else if (this.deps.botThreadId(botId) !== threadId) return { error: "Agentic Mode runs only in this bot's own chat, not in a group or another task. Tell the user to turn it on there." };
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
        this.enable(botId, threadId, packet);
      }
      const current = this.bots[botId]!;
      current.startAfter = parsed.data;
      current.revision++;
      this.save();
    } else if (!canStart) return { error: "only a turn the user started with their own message can turn Agentic Mode on" };
    else this.enable(botId, threadId, packet);
    return { ok: true };
  }

  pause(botId: string, reason: NonNullable<Entry["paused"]>): void {
    const entry = this.bots[botId];
    if (!entry?.on) return;
    if (entry.paused && (reason !== "bot-paused" || entry.paused === reason)) return;
    entry.paused = reason;
    this.save();
    this.deps.changed(botId);
  }

  view(botId: string): KeepGoingView {
    const entry = this.bots[botId];
    if (!entry?.on) return null;
    return { paused: entry.paused ?? (entry.ownerDeviceId !== this.deps.deviceId() ? "other-pc" : this.deps.botThreadId(botId) !== entry.threadId ? "task-changed" : null) };
  }

  receipts(botId: string): Receipt[] {
    return structuredClone(this.bots[botId]?.receipts ?? []);
  }

  /** Called on the routines tick; each bot is checked once per interval, never in a burst after a restart. */
  tick(): void {
    const now = this.now();
    for (const [botId, entry] of Object.entries(this.bots)) {
      if (!entry.on) continue;
      const last = this.lastCheck.get(botId);
      if (last === undefined) {
        this.lastCheck.set(botId, now);
        continue;
      }
      if (now - last < KEEP_GOING_INTERVAL_MS || this.checking.has(botId)) continue;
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
    const usage = usageSkip(report, this.now());
    if (usage) {
      if (usage === "usage-unknown" || usage === "usage-stale") this.pause(botId, usage);
      return this.skip(botId, usage);
    }
    const current = this.bots[botId]!;
    if (usagePause(current.paused)) {
      delete current.paused;
      this.save();
      this.deps.changed(botId);
    }
    const panes = await this.deps.livePanes(botId).catch(() => null);
    // the switch may have gone off, or been re-approved, while the bridge answered
    if (this.bots[botId]?.on !== true || this.bots[botId]!.revision !== revision) return this.skip(botId, "off");
    if (panes === null) return this.skip(botId, "panes-unknown");
    if (this.settle(botId, panes)) return this.skip(botId, "paused");
    if (panes > 0) return this.skip(botId, "workers-running");
    const gate = this.gate(botId);
    if ("skipped" in gate) return this.skip(botId, gate.skipped);
    const entry = this.bots[botId]!;
    const receipt: Receipt = { at: this.now(), step: gate.step, outcome: "pending", before: gate.before };
    entry.receipts = [...entry.receipts, receipt].slice(-RECEIPTS_KEPT);
    this.save();
    try {
      await this.deps.dispatch(botId, keepGoingPrompt(gate.step, gate.again), keepGoingTurnOptions(entry.threadId));
    } catch (error) {
      if (isBusyRejection(error)) {
        entry.receipts = entry.receipts.filter((item) => item !== receipt);
        this.save();
        return this.skip(botId, "busy");
      }
      receipt.outcome = "failed";
      this.save();
      this.log(`Agentic Mode: ${botId} dispatch failed: ${error instanceof Error ? error.message : String(error)}`);
      return { skipped: "dispatch-failed" };
    }
    this.log(`Agentic Mode: ${botId} started a pending step`);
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
    const now = this.now();
    if (entry.startAfter && now >= Date.parse(entry.startAfter)) {
      delete entry.startAfter;
      this.save();
    }
    if (entry.startAfter) return { skipped: "waiting" };
    const packet = this.deps.packet(threadId);
    if (!packet) return { skipped: "no-task-record" };
    const unfinished = packet.plan.some((item) => item.status === "pending" || item.status === "active");
    if (this.waits(botId, entry, unfinished ? needFromPerson(packet) : "")) return { skipped: "blockers" };
    // A failed turn leaves its step active. Nothing else would go on with it.
    const broken = packet.blockers.some(({ kind }) => kind === "engine") ? packet.plan.find((item) => item.status === "active") : undefined;
    const next = broken ?? packet.plan.find((item) => item.status === "pending");
    if (!next) return { skipped: "no-approved-step" };
    return { step: next.step, again: broken !== undefined, before: structuredClone(packet.plan) };
  }

  /** A task that needs the person says so once, or it would stand still and look switched on. */
  private waits(botId: string, entry: Entry, need: string): boolean {
    if (need === (entry.waiting ?? "")) return need !== "";
    if (need) entry.waiting = need;
    else delete entry.waiting;
    this.save();
    if (need) this.deps.waiting(botId, entry.threadId, need);
    return need !== "";
  }

  /** Grades the last dispatch; two in a row without progress pause the switch. */
  private settle(botId: string, panes: number): boolean {
    const entry = this.bots[botId]!;
    if (entry.paused) return true;
    const last = entry.receipts.at(-1);
    if (last?.outcome === "pending") {
      if (this.deps.busy(botId, entry.threadId)) return false;
      last.outcome = panes > 0 || moved(this.deps.packet(entry.threadId), last.before) ? "progress" : "no-progress";
      this.save();
    }
    const recent = entry.receipts.filter((receipt) => receipt.at >= entry.approvedAt).slice(-2);
    if (recent.length < 2 || !recent.every((receipt) => receipt.outcome === "no-progress" || receipt.outcome === "failed")) return false;
    entry.paused = "no-progress";
    this.save();
    this.log(`Agentic Mode: ${botId} paused after two dispatches without progress`);
    this.deps.paused(botId, entry.threadId);
    this.deps.changed(botId);
    return true;
  }

  private skip(botId: string, reason: KeepGoingSkip): KeepGoingResult {
    this.log(`Agentic Mode: ${botId} skipped (${reason})`);
    return { skipped: reason };
  }

  private log(line: string): void {
    (this.deps.log ?? console.info)(line);
  }

  private save(): boolean {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileAtomic(this.file, `${JSON.stringify({ v: 1, bots: this.bots }, null, 2)}\n`, { mode: 0o600 });
      return true;
    } catch (error) {
      console.error("Agentic Mode: save failed", error);
      return false;
    }
  }
}
