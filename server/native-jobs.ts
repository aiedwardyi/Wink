import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { warmPool } from "./drivers/warm-pool.ts";
import { redactSecretsInText } from "./redact.ts";

export const NATIVE_TTL = 2 * 60 * 60_000;
export type NativeJob = { id: string; threadId: string; command: string; cwd: string; at: number };
export type NativeResult = NativeJob & { result?: string };
type Listener = (event: NativeResult) => void;
const listeners = new Set<Listener>();
const parked = new Set<{ threadId: string; end: (lost: boolean) => void }>();

export function onNativeJob(listener: Listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function nativeJob(threadId: string, command: string, cwd: string): NativeJob {
  return { id: randomUUID(), threadId, command: clean(command), cwd: clean(cwd), at: Date.now() };
}

function clean(value: string) {
  return redactSecretsInText(value).replace(/[\r\n]+/g, " ").slice(0, 1024);
}

export function stoppedCommand(command: string, cwd: string) {
  return `Stopped ${JSON.stringify(command)} in ${JSON.stringify(cwd)}. Check before restarting with terminal_spawn background: true if still needed.`;
}

export function finishNativeJob(job: NativeJob, result?: string) {
  for (const listener of listeners) listener({ ...job, result: result && clean(result) });
}

// Only unfinished command items left behind by a settled turn count. Do not
// infer a background job from a shell string, a PID or a successful tool call.
// Match the Codex lease fingerprint: "" is default effort, undefined is another driver.
const owners = new Map<ChildProcess, { jobs: Map<string, NativeJob>; codexEffort?: string }>();
export function retainCommands(child: ChildProcess, threadId: string, cwd: string, open: Map<string, string>, codexEffort?: string) {
  if (!open.size) return;
  let jobs = owners.get(child)?.jobs;
  if (!jobs) {
    jobs = new Map();
    owners.set(child, { jobs, codexEffort });
    child.once("close", () => loseCommands(child));
  }
  for (const [id, command] of open) jobs.set(id, nativeJob(threadId, command, cwd));
  if (child.exitCode !== null || child.signalCode !== null) loseCommands(child);
}
export function commandEnded(child: ChildProcess, id: string) {
  owners.get(child)?.jobs.delete(id);
}
export function loseCommands(child: ChildProcess) {
  const jobs = owners.get(child)?.jobs;
  if (!jobs) return;
  owners.delete(child);
  for (const job of jobs.values()) finishNativeJob(job);
}

// Retire before assembling the destination prompt. Waiting until sendTurn
// invalidates the lease would put the restart hint one turn too late.
export function retireCommands(threadId: string, reason: "switched" | "stopped" | { codexEffort: string }) {
  for (const { jobs, codexEffort } of owners.values()) {
    if (typeof reason === "object" && (codexEffort === undefined || codexEffort === reason.codexEffort)) continue;
    if (![...jobs.values()].some(job => job.threadId === threadId)) continue;
    if (reason === "stopped") jobs.clear();
    warmPool.retire({ threadId }, reason === "stopped" ? "stopped" : "model switched");
    break;
  }
}

export function stopParked(threadId: string) {
  retireCommands(threadId, "stopped");
  for (const entry of parked) if (entry.threadId === threadId) entry.end(false);
}

// Shared across accounts. A parked child has no broker, turn or session slot.
// Keep the original task deadline even if a switch came late in its run.
export function parkNative(threadId: string, oldest: number, close: (lost: boolean) => void) {
  const remaining = oldest + NATIVE_TTL - Date.now();
  if (parked.size >= 2 || remaining <= 0 || !warmPool.hasFreeMemory()) return null;
  const entry = { threadId, end(lost: boolean) {
    if (!parked.delete(entry)) return;
    clearTimeout(deadline);
    close(lost);
  } };
  const deadline = setTimeout(() => entry.end(true), remaining);
  deadline.unref();
  parked.add(entry);
  return entry.end;
}
