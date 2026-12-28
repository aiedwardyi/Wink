import type { RuntimeEvent } from "./contracts.ts";
import type { LimitWaits, WaitScope } from "./limit-wait.ts";
import type { LimitWait } from "./limit-wait-store.ts";
import { routinePromptLine, type RoutineManager, type RoutineRun, type RoutineRunTrigger } from "./routines.ts";
import type { BotRecord } from "./store.ts";

interface RoutineLimitStartOptions {
  userMessageId?: string;
  unattended?: boolean;
  webhook?: boolean;
  forGuests?: boolean;
  answersGuest?: boolean;
  memberBegan?: boolean;
  keepGoingWake?: boolean;
  paneNoteWake?: boolean;
  automationSource?: RoutineRunTrigger;
  threadId: string;
  cardContinuation: true;
  limitWaitId: string;
  rootStart: { kind: "scheduled"; fireKey: string };
  excludeMessageIds?: string[];
  onDispatchError: () => void;
}

interface RoutineLimitDeps {
  bot(id: string): BotRecord | null | undefined;
  hasTask(botId: string, threadId: string): boolean;
  isGroupThread(threadId: string): boolean;
  isJoinedRoom(threadId: string): boolean;
  controlKey(bot: BotRecord, instanceId: string | undefined, independent: boolean, threadId: string): string;
  busy(botId: string, threadId: string): boolean;
  limitWaits(): Pick<LimitWaits, "store" | "holdingRun" | "dispatchFailed" | "cancel">;
  routines(): Pick<RoutineManager, "getRun" | "routinePrompt" | "isRunLive" | "handleRuntimeEvent" | "failHeldRun"> | null;
  startTurn(botId: string, prompt: string, opts: RoutineLimitStartOptions): Promise<{ cancelled?: boolean } | void>;
  now?: () => number;
}

/** Coordinates immediate subscription rotation for 1:1 routines, wakes, and webhooks without waiting for a reset. */
export function createRoutineLimits(deps: RoutineLimitDeps) {
  const now = deps.now ?? Date.now;
  // Runs whose last attempt failed on a limit/refusal and are staying open while another subscription is checked or started.
  const deferred = new Set<string>();
  // Latest dispatched continuation claim per run; prevents a superseded attempt's cleanup from settling a newer one.
  const inFlight = new Map<string, LimitWait>();

  const isSharedThread = (threadId: string) => deps.isGroupThread(threadId) || deps.isJoinedRoom(threadId);

  const settleDeferred = (runId: string) => {
    if (!deferred.has(runId) || inFlight.has(runId) || deps.limitWaits().holdingRun(runId)) return;
    deferred.delete(runId);
    deps.routines()?.failHeldRun(runId);
  };

  const dispatchEnded = (claim: LimitWait) => {
    const runId = claim.origin.routineRunId;
    if (!runId) return;
    if (inFlight.get(runId) === claim) inFlight.delete(runId);
    settleDeferred(runId);
  };

  return {
    canTrack(runId: string, threadId: string): boolean {
      const routines = deps.routines();
      const run = routines?.getRun(runId);
      if (!routines || !run || !routines.isRunLive(runId) || isSharedThread(threadId)) return false;
      return !run.sourceThreadId || !isSharedThread(run.sourceThreadId);
    },

    current(botId: string, instanceId?: string, scope?: WaitScope) {
      const bot = deps.bot(botId);
      if (!bot) return null;
      const runId = scope?.origin?.routineRunId;
      const threadId = runId ? scope?.threadId : bot.threadId;
      if (!threadId || !deps.hasTask(bot.id, threadId)) return null;
      if (runId ? !deps.routines()?.isRunLive(runId) : bot.paneWakePaused) return null;
      return {
        threadId,
        controlKey: deps.controlKey(bot, instanceId, false, threadId),
        get requestKey() { return deps.controlKey(bot, instanceId, true, threadId); },
        busy: deps.busy(botId, threadId),
      };
    },

    async dispatch(row: LimitWait, prompt: string): Promise<void> {
      const { routineRunId, ...origin } = row.origin;
      if (!routineRunId) return;
      const waits = deps.limitWaits();
      const routines = deps.routines();
      const run = routines?.getRun(routineRunId);
      const fail = () => {
        waits.dispatchFailed(row.id, row);
        dispatchEnded(row);
      };
      if (!routines || !run || !routines.isRunLive(routineRunId)) {
        fail();
        return;
      }
      // Chat runs are sent as control-plane lines, so replay has only a truncated run card; resend the full line with the chat continuation text.
      let text = prompt;
      if (run.threadId && run.triggerSource === "webhook" && run.prompt) {
        // A webhook has no chat replay. Carry only this run's original event to the next account.
        text = `${run.prompt}\n\n${prompt}`;
      } else if (!run.threadId) {
        const body = run.prompt ?? routines.routinePrompt(run.routineId);
        if (!body) {
          fail();
          return;
        }
        text = `${routinePromptLine(run, body, run.startedAt ?? now())}\n\n${prompt}`;
      }
      const automationSource = run.triggerSource ?? origin.automationSource ?? (run.manual ? "manual" : "schedule");
      inFlight.set(routineRunId, row);
      try {
        const started = await deps.startTurn(row.botId, text, {
          ...origin,
          forGuests: run.forGuests || origin.forGuests,
          answersGuest: run.answersGuest || origin.answersGuest,
          automationSource,
          webhook: run.webhook || origin.webhook || automationSource === "webhook" || undefined,
          threadId: row.threadId,
          cardContinuation: true,
          limitWaitId: row.id,
          rootStart: { kind: "scheduled", fireKey: run.id },
          excludeMessageIds: !run.threadId && run.cardMessageId ? [run.cardMessageId] : undefined,
          onDispatchError: fail,
        });
        if (started?.cancelled) fail();
      } catch {
        fail();
      }
    },

    dispatchEnded,

    onTurnCompleted(event: RuntimeEvent, botId: string, replyMessageId: string | undefined, canHold: boolean): { run: RoutineRun | null; held: boolean } {
      const routines = deps.routines();
      if (!routines) return { run: null, held: false };
      let held = false;
      const hold = (runId: string) => {
        if (!deps.limitWaits().holdingRun(runId)) return false;
        held = true;
        inFlight.delete(runId);
        deferred.add(runId);
        return true;
      };
      const run = routines.handleRuntimeEvent(event, botId, replyMessageId, canHold ? hold : undefined);
      if (run) {
        inFlight.delete(run.id);
        deferred.delete(run.id);
      }
      return { run, held };
    },

    released(row: LimitWait) {
      if (row.origin.routineRunId) settleDeferred(row.origin.routineRunId);
    },

    cancel(run: Pick<RoutineRun, "id" | "botId">) {
      deferred.delete(run.id);
      inFlight.delete(run.id);
      const waits = deps.limitWaits();
      for (const row of waits.store.all()) {
        if (row.botId === run.botId && row.origin.routineRunId === run.id) waits.cancel(run.botId, row.id);
      }
    },

    holdingBot(botId: string): boolean {
      const waits = deps.limitWaits();
      return waits.store.all().some((row) => row.botId === botId && row.origin.routineRunId !== undefined && waits.holdingRun(row.origin.routineRunId));
    },
  };
}
