// Event-loop stalls with their start and length. Stats keep only a bucket; the cold-open record
// names the ones an open sat behind, so a slow open with a fast handler can be told apart.
import { performance, PerformanceObserver } from "node:perf_hooks";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { getCallSites } from "node:util";

const LOOP_STALL_MIN_MS = 1_000;
const TICK_MS = 1_000;
const CPU_STEP_MS = 250;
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

let request = "", slowest = 0, query = "", callers = "", tickNumber = 0;

export function noteLoopRequest(label: string): void {
  request = label;
}

function timed(ms: number, sql: () => string): void {
  if (ms <= slowest) return;
  slowest = ms;
  query = sql();
  if (ms > LOOP_STALL_MIN_MS) {
    callers = getCallSites(24).flatMap(({ scriptName, functionName, lineNumber }) => {
      const file = scriptName.replaceAll("\\", "/").match(/\/(?:server|shared|src)\/(.+?\.[cm]?[jt]s)$/)?.[1];
      return file && !/^loop-stalls\.[jt]s$/.test(file) && !scriptName.includes("node_modules")
        ? [`${file}:${lineNumber} ${functionName || "(anonymous)"}`] : [];
    }).slice(0, 3).join(" <- ");
  }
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
  let faults = process.resourceUsage().majorPageFault, gc = 0;
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) gc += entry.duration;
  });
  observer.observe({ entryTypes: ["gc"] });
  let tick = performance.now();
  let marks = [{ at: tick, cpu: process.threadCpuUsage() }];
  const mark = (at: number) => marks.push({ at, cpu: process.threadCpuUsage() });
  setInterval(() => mark(performance.now()), CPU_STEP_MS).unref();
  timer = setInterval(() => {
    tickNumber++;
    const now = performance.now();
    const late = now - tick - TICK_MS;
    mark(now);
    const seen = marks;
    marks = seen.slice(-1);
    tick += late + TICK_MS;
    const previous = faults;
    faults = process.resourceUsage().majorPageFault;
    for (const entry of observer.takeRecords()) gc += entry.duration;
    const collected = Math.round(gc);
    gc = 0;
    const cause = [request, query && `${Math.round(slowest)} ms in ${query.replace(/\s+/g, " ").trim().slice(0, 110)}`].filter(Boolean).join(", ");
    const detail = [cause, callers].filter(Boolean).join(", ");
    request = query = callers = "";
    slowest = 0;
    if (late < LOOP_STALL_MIN_MS || late >= SLEEP_MS) return;
    const ms = Math.round(late);
    const stall: LoopStall = { start: Date.now() - ms, ms, ...(cause && { cause }) };
    // The hold is the widest gap between two marks.
    const gap = (i: number) => seen[i]!.at - seen[i - 1]!.at;
    let end = 1;
    for (let i = 2; i < seen.length; i++) if (gap(i) > gap(end)) end = i;
    const from = seen[end - 1]!.cpu, to = seen[end]!.cpu;
    const used = Math.round((to.user - from.user + to.system - from.system) / 1_000);
    console.warn(`[loop-stall] ${ms} ms (cpu ${used}, gc ${collected}, faults ${faults - previous})${detail && `: ${detail}`}`);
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
