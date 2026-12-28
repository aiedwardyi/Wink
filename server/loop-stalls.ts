// Event-loop stalls with their start and length. Stats keep only a bucket; the cold-open record
// names the ones an open sat behind, so a slow open with a fast handler can be told apart.
import { performance } from "node:perf_hooks";
import { DatabaseSync, StatementSync } from "node:sqlite";

const LOOP_STALL_MIN_MS = 1_000;
const TICK_MS = 1_000;
const KEEP = 64;
// A gap of minutes is the PC waking from sleep, not a stall.
const SLEEP_MS = 2 * 60_000;

export interface LoopStall {
  /** Wall time the loop stopped answering. */
  start: number;
  ms: number;
  /** The last request taken and the slowest query of that tick. */
  cause?: string;
}

const stalls: LoopStall[] = [];
const listeners = new Set<(stall: LoopStall) => void>();
let timer: ReturnType<typeof setInterval> | undefined;

let request = "", slowest = 0, query = "", tickNumber = 0;

export function noteLoopRequest(label: string): void {
  request = label;
}

function timed(ms: number, sql: () => string): void {
  if (ms <= slowest) return;
  slowest = ms;
  query = sql();
}

function timeQueries(): void {
  for (const method of ["get", "all", "run"] as const) {
    // SAFETY: each wrapped method takes bound parameters and returns what the original returns.
    const original = StatementSync.prototype[method] as (...args: unknown[]) => unknown;
    // SAFETY: the replacement forwards to the original with the same receiver and arguments.
    (StatementSync.prototype as unknown as Record<string, unknown>)[method] = function (this: StatementSync, ...args: unknown[]) {
      const start = performance.now();
      try {
        return original.apply(this, args);
      } finally {
        timed(performance.now() - start, () => this.sourceSQL);
      }
    };
  }
  // SAFETY: Both overloads forward their bound parameters to the same statement.
  const iterate = StatementSync.prototype.iterate as (...args: unknown[]) => ReturnType<StatementSync["iterate"]>;
  StatementSync.prototype.iterate = function (this: StatementSync, ...args: unknown[]) {
    const rows = iterate.apply(this, args);
    const statement = this;
    // Include the time spent consuming rows, but never a wait across ticks.
    return (function* () {
      const tick = tickNumber;
      const start = performance.now();
      try {
        return yield* rows;
      } finally {
        if (tick === tickNumber) timed(performance.now() - start, () => statement.sourceSQL);
      }
    })();
  };
  const { exec } = DatabaseSync.prototype;
  DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) {
    const start = performance.now();
    try {
      exec.call(this, sql);
    } finally {
      timed(performance.now() - start, () => sql);
    }
  };
}

/** Idempotent; the tick never keeps the process alive. */
export function watchLoopStalls(): void {
  if (timer) return;
  timeQueries();
  let tick = performance.now();
  timer = setInterval(() => {
    tickNumber++;
    const late = performance.now() - tick - TICK_MS;
    tick += late + TICK_MS;
    const cause = [request, query && `${Math.round(slowest)} ms in ${query.replace(/\s+/g, " ").trim().slice(0, 110)}`].filter(Boolean).join(", ");
    request = query = "";
    slowest = 0;
    if (late < LOOP_STALL_MIN_MS || late >= SLEEP_MS) return;
    const ms = Math.round(late);
    const stall: LoopStall = { start: Date.now() - ms, ms, ...(cause && { cause }) };
    console.warn(`[loop-stall] ${ms} ms${cause && `: ${cause}`}`);
    stalls.push(stall);
    if (stalls.length > KEEP) stalls.shift();
    for (const listener of listeners) listener(stall);
  }, TICK_MS);
  timer.unref();
}

export function onLoopStall(listener: (stall: LoopStall) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// A 1 s tick sees a stall up to TICK_MS after it began, so the earliest possible start counts.
export function loopStallsDuring(from: number, to: number): LoopStall[] {
  return stalls.filter((stall) => stall.start - TICK_MS < to && stall.start + stall.ms > from);
}
