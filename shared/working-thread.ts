/** Shared policy for active runs and their working threads. */

export type ActiveRunStatus = "queued" | "running" | "waiting";

const ACTIVE = new Set<string>(["queued", "running", "waiting"]);
const LIVE = new Set<string>(["running", "waiting"]);

export function isActiveRunStatus(status: string): status is ActiveRunStatus {
  return ACTIVE.has(status);
}

export function activeRunForRoutine<T extends { routineId: string; status: string }>(
  runs: readonly T[],
  routineId: string,
): T | undefined {
  return runs.find((run) => run.routineId === routineId && isActiveRunStatus(run.status));
}

export function workingThreadId(input: {
  busy: boolean;
  viewedThreadId: string;
  liveRoutineThreadId?: string | null;
}): string | null {
  if (input.liveRoutineThreadId) return input.liveRoutineThreadId;
  return input.busy ? input.viewedThreadId : null;
}

export function canSwitchWhileWorking(targetThreadId: string, working: string | null): boolean {
  return working == null || targetThreadId === working;
}

/** `working` names every chat of the bot that must stay: where it works, and where an alarm is about to start. */
export function canDeleteWhileWorking(targetThreadId: string, ...working: (string | null | undefined)[]): boolean {
  return !working.includes(targetThreadId);
}

/** Where a run's turn lives: its detached task, else the chat it fires in. */
export function runThread(run: { threadId?: string; sourceThreadId?: string }): string | undefined {
  return run.threadId ?? run.sourceThreadId;
}

type ChatTask = { threadId: string; createdAt?: number; lastMessageAt?: number | null };

function latestChat(tasks: readonly ChatTask[]): string | null {
  let latest: ChatTask | undefined;
  for (const task of tasks) {
    if (!latest || (task.lastMessageAt ?? -Infinity) > (latest.lastMessageAt ?? -Infinity) ||
        (latest.lastMessageAt == null && (task.createdAt ?? 0) > (latest.createdAt ?? 0))) latest = task;
  }
  return latest?.threadId ?? null;
}

/** Return to the routine's source when possible. A room source also moves the bot off the run thread. */
export function routineThreadReturn(input: {
  botId: string;
  viewedThreadId: string;
  tasks: readonly (ChatTask & { notesFrom?: unknown })[] | undefined;
  runs: readonly { routineName: string; status: string; threadId?: string; sourceThreadId?: string }[];
  groups: readonly { id: string; threadId: string; memberIds: readonly string[]; tasks?: readonly { threadId: string }[] }[];
}): { name: string; live: boolean; botThreadId: string | null; group: { id: string; threadId: string } | null } | null {
  const run = input.runs.find((candidate) => candidate.threadId === input.viewedThreadId);
  if (!run) return null;
  const routineThreads = new Set(input.runs.map((candidate) => candidate.threadId));
  const tasks = (input.tasks ?? []).filter((task) => !routineThreads.has(task.threadId) && !task.notesFrom);
  const source = run.sourceThreadId;
  const base = { name: run.routineName, live: LIVE.has(run.status) };
  if (source && tasks.some((task) => task.threadId === source)) return { ...base, botThreadId: source, group: null };
  const fallback = latestChat(tasks);
  const group = source
    ? input.groups.find(
      (candidate) =>
        candidate.memberIds.includes(input.botId) &&
        (candidate.threadId === source || (candidate.tasks ?? []).some((task) => task.threadId === source)),
    )
    : undefined;
  return { ...base, botThreadId: fallback, group: group && source ? { id: group.id, threadId: source } : null };
}

/** A group's notes chat on screen and the bot's latest conversation to go back to. */
export function notesThreadReturn(input: {
  viewedThreadId: string;
  tasks: readonly (ChatTask & { notesFrom?: { name: string } })[] | undefined;
  runs: readonly { threadId?: string }[];
}): { name: string; live: false; botThreadId: string | null; group: null; notes: true } | null {
  const notes = input.tasks?.find((task) => task.threadId === input.viewedThreadId)?.notesFrom;
  if (!notes) return null;
  const routineThreads = new Set(input.runs.map((run) => run.threadId));
  const tasks = (input.tasks ?? []).filter((task) => !task.notesFrom && !routineThreads.has(task.threadId));
  return { name: notes.name, live: false, botThreadId: latestChat(tasks), group: null, notes: true };
}
