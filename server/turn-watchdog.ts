import type { RuntimeEvent } from "./contracts.ts";

// Stall watchdog for dispatched turns.
//
// ask_bot has a 4-minute ceiling, while room turns have a separately
// configurable absolute ceiling. The main 1:1 path had none: a wedged CLI
// (hung network call, dead MCP child,
// a provider that stops streaming without exiting) left its bot busy
// forever — composer locked, screen poller running — until an interrupt or
// an app restart. This watchdog watches ACTIVITY, not duration: a turn may
// legitimately run for an hour while events keep flowing, but a turn whose
// thread has emitted nothing at all for `stallMs` is wedged. Turns parked
// on a human approval are exempt — waiting on a person is not a stall. So is
// a turn with a tool still in flight: a long build or test run emits nothing
// between item.started and item.completed, and killing it mid-call loses the
// whole turn. Silence past `stallMs` there only marks it quiet, so the user
// sees it and Stop ends it.
export interface WatchedTurn {
  threadId: string;
  botId: string;
  startedAt: number;
  lastEventAt: number;
  waitingOnHuman: boolean;
  /** Tool item ids started and not yet completed on this turn. */
  toolsInFlight: Set<string>;
  /** A tool in flight has been silent past stallMs. */
  quiet: boolean;
}

export interface TurnWatchdogOptions {
  stallMs: number;
  checkMs: number;
  /** Called once per stalled turn, after the entry is removed. */
  onStall: (turn: WatchedTurn) => void;
  /** Called when `quiet` flips. */
  onQuiet: (turn: WatchedTurn) => void;
  now?: () => number;
}

export class TurnWatchdog {
  private turns = new Map<string | symbol, WatchedTurn & { interrupt?: () => void }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private opts: TurnWatchdogOptions;

  // a plain field assignment, not a parameter property — the server runs
  // under Node's type-stripping, which cannot transform the latter
  constructor(opts: TurnWatchdogOptions) {
    this.opts = opts;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.sweep(), this.opts.checkMs);
    // never hold the process open just to watch for stalls
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.turns.clear();
  }

  private newTurn(threadId: string, botId: string): WatchedTurn {
    const at = this.now();
    return {
      threadId,
      botId,
      startedAt: at,
      lastEventAt: at,
      waitingOnHuman: false,
      toolsInFlight: new Set(),
      quiet: false,
    };
  }

  /** A turn was dispatched on this thread. */
  watch(threadId: string, botId: string): WatchedTurn {
    const turn = this.newTurn(threadId, botId);
    this.turns.set(threadId, turn);
    return turn;
  }

  /** A retained engine shares the sweep but never owns the foreground slot
   * or its quiet indicator. Its permission requests are denied automatically. */
  watchDiverted(threadId: string, botId: string, interrupt: () => void) {
    const key = Symbol(threadId);
    const turn = { ...this.newTurn(threadId, botId), interrupt };
    this.turns.set(key, turn);
    return {
      activity: (event: RuntimeEvent) => {
        turn.lastEventAt = this.now();
        if (event.type === "item.started" && event.itemType === "tool" && event.itemId) turn.toolsInFlight.add(event.itemId);
        if (event.type === "item.completed" && event.itemType === "tool" && event.itemId) turn.toolsInFlight.delete(event.itemId);
      },
      settle: () => this.turns.delete(key),
    };
  }

  private heard(turn: WatchedTurn): void {
    turn.lastEventAt = this.now();
    if (!turn.quiet) return;
    turn.quiet = false;
    this.opts.onQuiet(turn);
  }

  /** Any provider event for the thread proves the turn is alive. */
  touch(threadId: string): void {
    const turn = this.turns.get(threadId);
    if (turn) this.heard(turn);
  }

  /** request.opened → true (a human is deciding; not a stall however long
   * they take); request.resolved → false (the clock restarts). */
  setWaitingOnHuman(threadId: string, waiting: boolean): void {
    const turn = this.turns.get(threadId);
    if (!turn) return;
    turn.waitingOnHuman = waiting;
    this.heard(turn);
  }

  /** A tool call opened; it holds the stall clock until it completes or the
   * turn settles. Untracked when the driver emits no item id. */
  toolStarted(threadId: string, itemId: string): void {
    this.turns.get(threadId)?.toolsInFlight.add(itemId);
  }

  toolCompleted(threadId: string, itemId: string): void {
    this.turns.get(threadId)?.toolsInFlight.delete(itemId);
  }

  /** The turn settled normally — stop watching it. */
  settle(threadId: string, expected?: WatchedTurn): void {
    if (expected && this.turns.get(threadId) !== expected) return;
    this.turns.delete(threadId);
  }

  watching(threadId: string): boolean {
    return this.turns.has(threadId);
  }

  /** Visible for tests; the interval calls this. */
  sweep(at = this.now()): void {
    for (const [key, turn] of this.turns) {
      if (turn.waitingOnHuman || at - turn.lastEventAt < this.opts.stallMs) continue;
      if (turn.toolsInFlight.size > 0) {
        if (turn.interrupt || turn.quiet) continue;
        turn.quiet = true;
        this.opts.onQuiet(turn);
        continue;
      }
      this.turns.delete(key);
      if (turn.interrupt) turn.interrupt();
      else this.opts.onStall(turn);
    }
  }
}
